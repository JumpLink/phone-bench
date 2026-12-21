// The limera1n payload and its request sequence: the port of test_apple.py's
// PayloadTests and the limera1n part of PwnTests.

import { describe, expect, it } from '@gjsify/unit';

import { BOOTROMS, IPHONE4_BOOTROM, PLACEHOLDER_BASE, buildPayload } from './apple-dfu.js';
import { AppleDfuError } from './apple-dfu.js';
import { runLimera1nPwn } from './apple-pwn.js';
import type { PwnStep } from './apple-pwn.js';
import type { DfuDevice } from './dfu-connection.js';

const IPHONE3GS_DFU =
    'CPID:8920 CPRV:20 CPFM:03 SCEP:03 BDID:00 ECID:00A2F90E40D2E2CE IBFL:3C SRTG:[iBoot-359.3]';
const PWNED_LIMERA1N_DFU = `PWND:[limera1n] ${IPHONE3GS_DFU}`;

/** The synthetic shellcode: filler and the placeholder table. */
function syntheticShellcode(): Uint8Array {
    const data = new Uint8Array(280 + 22 * 4);
    data.fill(0x11, 0, 280);
    const view = new DataView(data.buffer);
    for (let index = 0; index < 22; index++) view.setUint32(280 + index * 4, PLACEHOLDER_BASE + index, true);
    return data;
}

/** Runs a function and returns what it raised. */
function raised(run: () => unknown): unknown {
    try {
        run();
        return undefined;
    } catch (error) {
        return error;
    }
}

/** One transfer the fake device saw. */
interface Transfer {
    readonly direction: 'in' | 'out';
    readonly request: number;
    readonly timeout: number;
    readonly length: number;
}

/**
 * A DFU device that turns pwned on the second reset, like the Python fake.
 *
 * It records the transfers and abandons the one request the exploit submits
 * on purpose.
 */
class FakeDevice implements DfuDevice {
    readonly vendorId = 0x05ac;
    readonly productId = 0x1227;
    serialNumber = IPHONE3GS_DFU;
    readonly transfers: Transfer[] = [];
    resets = 0;
    opened = 0;
    closed = 0;

    async open(): Promise<void> {
        this.opened++;
    }
    async close(): Promise<void> {
        this.closed++;
    }
    async reset(): Promise<void> {
        this.resets++;
        if (this.resets === 2) this.serialNumber = PWNED_LIMERA1N_DFU;
    }
    async claimInterface(): Promise<void> {}
    async releaseInterface(): Promise<void> {}
    async clearHalt(): Promise<void> {}
    async controlTransferIn(setup: { request: number; timeout?: number }, length: number) {
        this.transfers.push({
            direction: 'in',
            request: setup.request,
            timeout: setup.timeout ?? 5000,
            length,
        });
        return { data: new DataView(new Uint8Array(length).fill(0x5a).buffer), status: 'ok' as const };
    }
    async controlTransferOut(setup: { request: number; timeout?: number }, data: BufferSource) {
        const view =
            data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        this.transfers.push({
            direction: 'out',
            request: setup.request,
            timeout: setup.timeout ?? 5000,
            length: view.length,
        });
        if (setup.request === 2 && setup.timeout === 10) throw new Error('stalled');
        return { bytesWritten: view.length, status: 'ok' as const };
    }
    async controlTransferOutSubmit(
        setup: { request: number; timeout?: number },
        data: BufferSource,
    ): Promise<{ status: number; pending: boolean }> {
        const view =
            data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        this.transfers.push({
            direction: 'out',
            request: setup.request,
            timeout: setup.timeout ?? 5000,
            length: view.length,
        });
        return { status: -104, pending: true };
    }
}

export default async () => {
    await describe('the limera1n payload', async () => {
        await it('has one constant table of 22 words per bootrom', () => {
            expect(new Set(BOOTROMS.map((bootrom) => bootrom.constants.length))).toStrictEqual(new Set([22]));
        });

        await it('is sixteen heap blocks, then the shellcode, then the constants', () => {
            const bootrom = IPHONE4_BOOTROM;
            const payload = buildPayload(syntheticShellcode(), bootrom);
            const block = new Uint8Array(64);
            const view = new DataView(block.buffer);
            view.setUint32(0, 0x405, true);
            view.setUint32(4, 0x101, true);
            view.setUint32(8, 0x84000401, true);
            view.setUint32(12, bootrom.exploitLr, true);
            block.fill(0xcc, 16);

            expect(payload.length).toStrictEqual(16 * 64 + 280 + 88);
            for (let index = 0; index < 16; index++) {
                expect(payload.subarray(index * 64, (index + 1) * 64)).toStrictEqual(block);
            }
            expect(payload.subarray(1024, 1304)).toStrictEqual(new Uint8Array(280).fill(0x11));
            const tail = new DataView(payload.buffer, payload.byteOffset + payload.length - 88, 88);
            bootrom.constants.forEach((constant, index) =>
                expect(tail.getUint32(index * 4, true)).toStrictEqual(constant),
            );
        });

        await it('refuses other placeholders', () => {
            const shellcode = syntheticShellcode();
            new DataView(shellcode.buffer).setUint32(shellcode.length - 4, 0xdeadbeef, true);
            const error = raised(() => buildPayload(shellcode, IPHONE4_BOOTROM));
            expect(error instanceof AppleDfuError).toStrictEqual(true);
            expect(String(error)).toContain('placeholders');
        });
    });

    await describe('the limera1n sequence', async () => {
        await it('downloads, abandons the stalled request and ends in pwned DFU', async () => {
            const device = new FakeDevice();
            const steps: PwnStep[] = [];
            const result = await runLimera1nPwn(
                { ecid: '00a2f90e40d2e2ce', bootrom: IPHONE4_BOOTROM },
                syntheticShellcode(),
                {
                    findDevice: async () => device,
                    openable: async () => true,
                    sleep: async () => {},
                    onStep: (step) => steps.push(step),
                },
            );
            expect(result.pwned).toStrictEqual('limera1n');
            expect(result.device.serialNumber).toStrictEqual(PWNED_LIMERA1N_DFU);
            expect(steps.map((step) => step.step)).toStrictEqual([
                'download',
                'stalled_request',
                'abort',
                'reset',
                'image_validation',
            ]);
            expect(device.resets).toStrictEqual(3);

            const downloads = device.transfers.filter(
                (transfer) => transfer.direction === 'out' && transfer.request === 1,
            );
            expect(downloads.length).toBeGreaterThan(0);
            const status = device.transfers.find(
                (transfer) => transfer.direction === 'in' && transfer.request === 1,
            );
            expect(status?.length).toStrictEqual(1);
        });
    });
};
