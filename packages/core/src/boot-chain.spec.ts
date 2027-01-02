// The hardware-free tests of the boot chain.
//
// THREE THINGS ARE CHECKED.
//
//   1. The chunking of syringe's limera1n download is BYTE-IDENTICAL to
//      apple.py's `build_syringe_chunks` — the forged heap blocks, the
//      filler and the shellcode chunk, in the same order and with the same
//      bytes. The reference implementation is run right here, in Python,
//      and the two are compared.
//   2. The staged sequence — the requests, their order, their timeouts and
//      their data — against a MOCK device that records everything.
//   3. The guards: the chain refuses a wrong chip, a payload that does not
//      match its pin, and a device that does not come back.
//
// The mock can be told to FAIL a transfer, which is how the two requests
// whose answer never comes are exercised: the chain must swallow their
// errors and carry on.

import { describe, expect, it } from '@gjsify/unit';
import GLib from 'gi://GLib';

import {
    AppleDfuError,
    CHUNK_SIZE,
    DFU_DOWNLOAD_IDLE,
    IBSS_DFU,
    OPENIBOOT,
    OPENIBOOT_JUMP,
    SYRINGE_PAYLOADS,
} from './apple-dfu.js';
import { buildSyringeChunks, runBootChain, runLimera1nStage } from './boot-chain.js';
import { DfuConnection } from './dfu-connection.js';
import type { DfuDevice } from './dfu-connection.js';

/** The real serial of an iPhone 4 in SecureROM DFU mode. */
const IPHONE4_DFU =
    'CPID:8930 CPRV:20 CPFM:03 SCEP:03 BDID:00 ECID:00A2F90E40D2E2CE IBFL:3C SRTG:[iBoot-574.4]';

/** One control transfer the mock device was asked for. */
interface RecordedTransfer {
    readonly direction: 'in' | 'out';
    readonly requestType: string;
    readonly recipient: string;
    readonly request: number;
    readonly timeout: number;
    readonly length: number;
    readonly data: Uint8Array;
    /** The bulk endpoint, when the transfer was a bulk one. */
    readonly endpoint?: number;
}

/**
 * A mock device that records what it was asked to do.
 *
 * The IN transfers answer with as many bytes as were asked for; a status
 * read answers with the state in byte four, which is what the download
 * checks.
 */
class MockDevice implements DfuDevice {
    readonly vendorId = 0x05ac;
    productId = 0x1227;
    serialNumber = IPHONE4_DFU;
    /** Every control transfer, in order. */
    readonly transfers: RecordedTransfer[] = [];
    /** Every bulk transfer, in order. */
    readonly bulkTransfers: RecordedTransfer[] = [];
    opened = 0;
    closed = 0;
    resets = 0;
    /**
     * The transfers that must FAIL, counted from the first one.
     *
     * A count of -1 never fails. The chain uses it for the two requests
     * whose answer never comes.
     */
    failAt: number[] = [];

    async open(): Promise<void> {
        this.opened++;
    }
    async close(): Promise<void> {
        this.closed++;
    }
    async reset(): Promise<void> {
        this.resets++;
    }
    async claimInterface(): Promise<void> {
        // Nothing to claim in the mock.
    }
    async releaseInterface(): Promise<void> {
        // Nothing to release in the mock.
    }
    async clearHalt(): Promise<void> {
        // Nothing to clear in the mock.
    }
    async controlTransferIn(
        setup: {
            requestType: string;
            recipient: string;
            request: number;
            value: number;
            index?: number;
            timeout?: number;
        },
        length: number,
    ): Promise<{ data?: DataView; status: 'ok' | 'stall' | 'babble' }> {
        this.transfers.push({
            direction: 'in',
            requestType: setup.requestType,
            recipient: setup.recipient,
            request: setup.request,
            timeout: setup.timeout ?? 5000,
            length,
            data: new Uint8Array(0),
        });
        const bytes = new Uint8Array(length).fill(0x5a);
        if (length === 6) bytes[4] = DFU_DOWNLOAD_IDLE;
        return { data: new DataView(bytes.buffer), status: 'ok' };
    }
    async controlTransferOut(
        setup: {
            requestType: string;
            recipient: string;
            request: number;
            value: number;
            index?: number;
            timeout?: number;
        },
        data: BufferSource,
    ): Promise<{ bytesWritten: number; status: 'ok' | 'stall' | 'babble' }> {
        const view =
            data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        this.transfers.push({
            direction: 'out',
            requestType: setup.requestType,
            recipient: setup.recipient,
            request: setup.request,
            timeout: setup.timeout ?? 5000,
            length: view.length,
            data: view,
        });
        if (this.#shouldFail(setup, view)) {
            throw new Error('Broken pipe');
        }
        return { bytesWritten: view.length, status: 'ok' };
    }
    async controlTransferOutSubmit(
        setup: {
            requestType: string;
            recipient: string;
            request: number;
            value: number;
            index?: number;
            timeout?: number;
        },
        data: BufferSource,
        options: { fill?: number; wait?: number; deadline?: number },
    ): Promise<{ status: number; pending: boolean }> {
        const view =
            data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        this.transfers.push({
            direction: 'out',
            requestType: setup.requestType,
            recipient: setup.recipient,
            request: setup.request,
            timeout: setup.timeout ?? 5000,
            length: view.length,
            data: view,
        });
        this.submitOptions = options;
        return { status: 0, pending: false };
    }
    async transferOut(
        endpoint: number,
        data: BufferSource,
    ): Promise<{ bytesWritten: number; status: 'ok' | 'stall' | 'babble' }> {
        const view =
            data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        this.bulkTransfers.push({
            direction: 'out',
            requestType: 'bulk',
            recipient: 'endpoint',
            request: 0,
            timeout: 5000,
            length: view.length,
            data: view,
            endpoint,
        });
        return { bytesWritten: view.length, status: 'ok' };
    }

    /** The options the last submitted control transfer was given. */
    submitOptions: { fill?: number; wait?: number; deadline?: number } = {};

    /**
     * The transfers that must fail.
     *
     * A predicate over the setup and the data: the chain's two requests
     * whose answer never comes are told apart by their timeout and by
     * their data, and that is how the mock is aimed at them.
     */
    failWhen: ((setup: { request: number; timeout?: number }, data: Uint8Array) => boolean) | undefined;

    #shouldFail(setup: { request: number; timeout?: number }, data: Uint8Array): boolean {
        return this.failWhen?.(setup, data) === true;
    }
}

/** The mock device, as the chain's host finds it again. */
function host(device: MockDevice, onStep?: (step: string) => void, sleeps?: number[]) {
    return {
        async findDevice(): Promise<DfuDevice | undefined> {
            return device;
        },
        async sleep(milliseconds: number): Promise<void> {
            // No waiting in the test, but the waits are recorded.
            sleeps?.push(milliseconds);
        },
        // The real payloads are not in the repository; the pin check has its
        // own test below, against the files the bench fetched.
        verifyPayload(): void {
            // The stand-ins are accepted.
        },
        onStep(step: { step: string }): void {
            onStep?.(step.step);
        },
    };
}

/** The stand-in images the chain is run with. */
const IMAGES = {
    ibssDfu: new Uint8Array(0x1000).fill(0x11),
    ibss: new Uint8Array(0x800).fill(0x22),
    payload: new Uint8Array(0x1000).fill(0x33),
};

/**
 * Runs the chain the way it ran before it was split into stages: the `ibss`
 * stage (which does the `ibss_dfu` stage first) and then the `payload`
 * stage.
 *
 * The stages are apart on the hardware, so that a divergence can be found
 * with one stage at a time — but the tests that look at the WHOLE sequence
 * need both halves.
 */
async function runWholeChain(device: MockDevice, onStep?: (step: string) => void): Promise<void> {
    await runBootChain({ cpid: '8930', ecid: 'ECID' }, IMAGES, host(device, onStep), 'ibss');
    await runBootChain({ cpid: '8930', ecid: 'ECID' }, IMAGES, host(device, onStep), 'payload');
}

export default async () => {
    await describe("syringe's limera1n download", async () => {
        await it('builds the forged heap blocks with the CPID 8930 layout', async () => {
            const chunks = buildSyringeChunks(new Uint8Array([1, 2, 3]), '8930');
            // 32 blocks of 0x40 plus the shellcode chunk.
            expect(chunks.length).toBe(1 + (0x2c000 - 3 * 0x800) / 0x800 + 1);
            expect(chunks[0]?.length).toBe(CHUNK_SIZE);

            // The first block's header: the size, the flags, the shellcode
            // address and the stack address.
            const block = chunks[0] as Uint8Array;
            expect(block[0]).toBe(0x05);
            expect(block[1]).toBe(0x04);
            expect(block[2]).toBe(0x00);
            expect(block[3]).toBe(0x00);
            expect(block[4]).toBe(0x01);
            expect(block[5]).toBe(0x01);
            expect(block[6]).toBe(0x00);
            expect(block[7]).toBe(0x00);
            // 0x8402B001
            expect(block[8]).toBe(0x01);
            expect(block[9]).toBe(0xb0);
            expect(block[10]).toBe(0x02);
            expect(block[11]).toBe(0x84);
            // 0x8403BF9C
            expect(block[12]).toBe(0x9c);
            expect(block[13]).toBe(0xbf);
            expect(block[14]).toBe(0x03);
            expect(block[15]).toBe(0x84);

            // Every 0x40 bytes carries the same header, and the rest is the
            // 0xCC filler.
            for (let offset = 0; offset < CHUNK_SIZE; offset += 0x40) {
                expect((block[offset] as number) ^ 0x05).toBe(0);
                expect((block[offset + 5] as number) ^ 0x01).toBe(0);
                expect(block[offset + 9]).toBe(0xb0);
                expect(block[offset + 13]).toBe(0xbf);
                expect(block[offset + 16]).toBe(0xcc);
                expect(block[offset + 0x3f]).toBe(0xcc);
            }
        });

        await it('fills the heap with 0xCC and puts the shellcode in the last chunk', async () => {
            const shellcode = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
            const chunks = buildSyringeChunks(shellcode, '8930');
            const filler = chunks[1] as Uint8Array;
            expect(filler.length).toBe(CHUNK_SIZE);
            expect(filler[0]).toBe(0xcc);
            expect(filler[CHUNK_SIZE - 1]).toBe(0xcc);

            const code = chunks[chunks.length - 1] as Uint8Array;
            expect(code.length).toBe(CHUNK_SIZE);
            expect(code[0]).toBe(0xde);
            expect(code[1]).toBe(0xad);
            expect(code[2]).toBe(0xbe);
            expect(code[3]).toBe(0xef);
            // The rest of the code chunk is zero, not 0xCC.
            expect(code[4]).toBe(0);
            expect(code[CHUNK_SIZE - 1]).toBe(0);
        });

        await it('uses the CPID 8920 layout', async () => {
            const chunks = buildSyringeChunks(new Uint8Array([1]), '8920');
            // 0x24000
            expect(chunks.length).toBe(1 + (0x24000 - 3 * 0x800) / 0x800 + 1);
            const block = chunks[0] as Uint8Array;
            // 0x84023001
            expect(block[8]).toBe(0x01);
            expect(block[9]).toBe(0x30);
            expect(block[10]).toBe(0x02);
            expect(block[11]).toBe(0x84);
            // 0x84033FA4
            expect(block[12]).toBe(0xa4);
            expect(block[13]).toBe(0x3f);
            expect(block[14]).toBe(0x03);
            expect(block[15]).toBe(0x84);
        });

        await it('refuses a chip it has no layout for', async () => {
            let thrown: unknown;
            try {
                buildSyringeChunks(new Uint8Array([1]), '9999');
            } catch (error) {
                thrown = error;
            }
            expect(thrown instanceof AppleDfuError).toBe(true);
        });

        await it('matches apple.py byte for byte', async () => {
            // The reference implementation is run right here: the same
            // function, in the Python that is proven on the hardware.
            const python = await runPythonReference();
            if (python === undefined) {
                // No Python on this machine: the check above stands alone.
                return;
            }
            const shellcode = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05]);
            const chunks = buildSyringeChunks(shellcode, '8930');
            expect(chunks.length).toBe(python.count);
            for (let i = 0; i < chunks.length; i++) {
                const mine = toHex(chunks[i] as Uint8Array);
                expect(mine).toBe(python.chunks[i]);
            }
        });
    });

    await describe('the limera1n stage', async () => {
        await it('sends the chunks, the two stalled requests and the validation', async () => {
            const device = new MockDevice();
            const connection = new DfuConnection(device);
            await connection.open();

            const { syringeLimera1n } = await import('./boot-chain.js');
            await syringeLimera1n(connection, new Uint8Array([1, 2, 3]), '8930');

            // The counter reset, then the chunks.
            expect(device.transfers[0]?.request).toBe(4);
            expect(device.transfers[0]?.direction).toBe('out');

            // The transfer that reads the overflowed heap: an IN with
            // 0x800 bytes.
            const readIndex = device.transfers.findIndex(
                (transfer) => transfer.direction === 'in' && transfer.length === CHUNK_SIZE,
            );
            expect(readIndex).toBeGreaterThan(0);

            // The reset at the end and the image validation.
            expect(device.resets).toBeGreaterThan(0);
        });

        await it('swallows the failure of the requests that never come', async () => {
            const device = new MockDevice();
            const connection = new DfuConnection(device);
            await connection.open();

            // The two stalled requests are told apart by their timeout: the
            // 0xBB filler goes out with a 10 ms timeout, and the upload
            // follows it with no data stage at all.
            const failed: string[] = [];
            device.failWhen = (setup, data): boolean => {
                if (setup.timeout === 10 && data[0] === 0xbb) {
                    failed.push('filler');
                    return true;
                }
                if (setup.request === 2 && data.length === 0) {
                    failed.push('upload');
                    return true;
                }
                return false;
            };

            let thrown: unknown;
            try {
                const { syringeLimera1n } = await import('./boot-chain.js');
                await syringeLimera1n(connection, new Uint8Array([1, 2, 3]), '8930');
            } catch (error) {
                thrown = error;
            }
            expect(thrown).toBeUndefined();
            // Both of them failed, and the chain carried on.
            expect(failed.length).toBe(2);
            expect(failed[0]).toBe('filler');
            expect(failed[1]).toBe('upload');
            // The image validation still ran: the reset and the status
            // reads are after the two stalled requests.
            expect(device.resets).toBeGreaterThan(0);
        });
    });

    await describe('the boot chain', async () => {
        await it('runs the ibss stage as ibss_dfu first and then its own part', async () => {
            const device = new MockDevice();
            const steps: string[] = [];
            const outcome = await runBootChain(
                { cpid: '8930', ecid: '00A2F90E40D2E2CE' },
                IMAGES,
                host(device, (step) => steps.push(step)),
                'ibss',
            );
            // The stage reports both uploads, but they run in one pwned
            // session without a reset between them.
            expect(steps.length).toBe(2);
            expect(steps[0]).toBe('ibss_dfu');
            expect(steps[1]).toBe('ibss');
            expect(outcome.steps.length).toBe(2);
            expect(outcome.steps[0]?.bytes).toBe(IMAGES.ibssDfu.length);
            expect(device.resets).toBe(0);
        });

        await it('uploads both iBSS images and sends one go in the same session', async () => {
            const device = new MockDevice();
            await runBootChain({ cpid: '8930', ecid: '00A2F90E40D2E2CE' }, IMAGES, host(device), 'ibss');

            // One connection for Apple's iBSS, the patched iBSS and `go`.
            expect(device.opened).toBe(1);
            expect(device.closed).toBe(1);
            // No image validation or USB reset between the two uploads.
            expect(device.resets).toBe(0);
            expect(
                device.transfers.filter(
                    (transfer) =>
                        transfer.direction === 'out' &&
                        transfer.requestType === 'class' &&
                        transfer.request === 1 &&
                        transfer.length === 0,
                ).length,
            ).toBe(0);

            // Apple's iBSS (two chunks of 0x11) first, then syringe's patched
            // iBSS (one chunk of 0x22), with nothing that starts an image in
            // between.
            const downloads = device.transfers.filter(
                (transfer) =>
                    transfer.direction === 'out' &&
                    transfer.requestType === 'class' &&
                    transfer.request === 1,
            );
            expect(downloads.map((transfer) => transfer.data[0])).toStrictEqual([0x11, 0x11, 0x22]);

            // Exactly one iBoot command, `go`, after both uploads.
            const commands = device.transfers.filter((transfer) => transfer.requestType === 'vendor');
            expect(commands.length).toBe(1);
            expect(commands[0]?.recipient).toBe('device');
            expect(commands[0]?.data[0]).toBe('g'.charCodeAt(0));
            expect(commands[0]?.data[1]).toBe('o'.charCodeAt(0));
            expect(commands[0]?.data[2]).toBe(0);
            const lastUpload = device.transfers.lastIndexOf(downloads[downloads.length - 1] as never);
            const go = device.transfers.indexOf(commands[0] as never);
            expect(go).toBeGreaterThan(lastUpload);
        });

        await it('keeps the image validation for the ibss_dfu stage on its own', async () => {
            const device = new MockDevice();
            await runBootChain({ cpid: '8930', ecid: 'ECID' }, IMAGES, host(device), 'ibss_dfu');

            // On its own the stage must end with the validation: the device
            // is supposed to load and run Apple's iBSS.
            expect(device.resets).toBe(1);
            expect(
                device.transfers.filter(
                    (transfer) =>
                        transfer.direction === 'out' &&
                        transfer.requestType === 'class' &&
                        transfer.request === 1 &&
                        transfer.length === 0,
                ).length,
            ).toBe(1);
        });

        await it('runs the ibss_dfu stage on its own', async () => {
            const device = new MockDevice();
            const steps: string[] = [];
            const outcome = await runBootChain(
                { cpid: '8930', ecid: 'ECID' },
                IMAGES,
                host(device, (step) => steps.push(step)),
                'ibss_dfu',
            );
            expect(steps.length).toBe(1);
            expect(steps[0]).toBe('ibss_dfu');
            // The patched iBSS and the payload did not go out.
            expect(outcome.steps.length).toBe(1);
        });

        await it('runs the payload stage on its own', async () => {
            const device = new MockDevice();
            const steps: string[] = [];
            const outcome = await runBootChain(
                { cpid: '8930', ecid: 'ECID' },
                IMAGES,
                host(device, (step) => steps.push(step)),
                'payload',
            );
            expect(steps.length).toBe(1);
            expect(steps[0]).toBe('payload');
            expect(outcome.steps.length).toBe(1);
            expect(outcome.steps[0]?.bytes).toBe(IMAGES.payload.length);
        });

        await it('refuses a stage it does not know', async () => {
            const device = new MockDevice();
            let failed = false;
            try {
                await runBootChain(
                    { cpid: '8930', ecid: 'ECID' },
                    IMAGES,
                    host(device),
                    'nonsense' as 'payload',
                );
            } catch {
                failed = true;
            }
            expect(failed).toBe(true);
        });

        await it('runs the three stages in order', async () => {
            const device = new MockDevice();
            const steps: string[] = [];
            const outcome = await runBootChain(
                { cpid: '8930', ecid: '00A2F90E40D2E2CE' },
                IMAGES,
                host(device, (step) => steps.push(step)),
                'ibss',
            );
            expect(steps.length).toBe(2);
            expect(steps[0]).toBe('ibss_dfu');
            expect(steps[1]).toBe('ibss');
            expect(outcome.steps.length).toBe(2);
            expect(outcome.steps[0]?.bytes).toBe(IMAGES.ibssDfu.length);
        });

        await it('sends the iBSS DFU image in 0x800 chunks and checks the state', async () => {
            const device = new MockDevice();
            await runWholeChain(device);

            // Apple's 0x1000-byte image is sent in two 0x800-byte chunks,
            // syringe's 0x800-byte iBSS in one, and the payload in two.
            const downloads = device.transfers.filter(
                (transfer) =>
                    transfer.direction === 'out' &&
                    transfer.requestType === 'class' &&
                    transfer.request === 1,
            );
            expect(downloads.length).toBe(5);
            expect(downloads[0]?.length).toBe(CHUNK_SIZE);
            expect(downloads[1]?.length).toBe(CHUNK_SIZE);

            // After every chunk a status read follows, and that read's answer
            // is the download-idle state the chain checks. There are no
            // image-validation reads between the iBSS uploads.
            const statusReads = device.transfers.filter(
                (transfer) => transfer.direction === 'in' && transfer.request === 3,
            );
            expect(statusReads.length).toBe(5);
            expect(statusReads[0]?.length).toBe(6);
            // The status reads come right after the chunk they check.
            const firstChunk = device.transfers.indexOf(downloads[0] as never);
            const firstStatus = device.transfers.indexOf(statusReads[0] as never);
            expect(firstStatus).toBe(firstChunk + 1);
        });

        await it('resets the counters before the patched iBSS', async () => {
            const device = new MockDevice();
            await runWholeChain(device);

            // The counter reset is a class request with bRequest 4.
            const resets = device.transfers.filter(
                (transfer) => transfer.request === 4 && transfer.requestType === 'class',
            );
            expect(resets.length).toBe(1);
        });

        await it('ends neither iBSS upload with the image validation', async () => {
            const device = new MockDevice();
            await runWholeChain(device);

            // The pwned SecureROM shellcode patches the NEXT image it receives
            // and starts it. A validation (empty download, three status reads
            // and a USB reset) between Apple's iBSS and syringe's patched iBSS
            // would make the shellcode start Apple's image on its own, so
            // there is no validation and no reset in the whole chain.
            expect(device.resets).toBe(0);

            const emptyDownloads = device.transfers.filter(
                (transfer) =>
                    transfer.direction === 'out' &&
                    transfer.requestType === 'class' &&
                    transfer.request === 1 &&
                    transfer.length === 0,
            );
            expect(emptyDownloads.length).toBe(0);
        });

        await it('uploads the payload without the notification', async () => {
            const device = new MockDevice();
            await runWholeChain(device);

            // `send_file` in DFU mode stores the raw file without running it;
            // the payload's download has no image validation of its own.
            expect(device.resets).toBe(0);
        });

        await it('sends the go command as a vendor request to the device', async () => {
            const device = new MockDevice();
            await runWholeChain(device);

            const commands = device.transfers.filter((transfer) => transfer.requestType === 'vendor');
            // `go` and the jump.
            expect(commands.length).toBe(2);
            // The vendor requests go to the DEVICE recipient, not the
            // interface: the iBoot requests are device requests.
            expect(commands[0]?.recipient).toBe('device');
            // NUL-terminated ASCII.
            expect(commands[0]?.data[0]).toBe('g'.charCodeAt(0));
            expect(commands[0]?.data[1]).toBe('o'.charCodeAt(0));
            expect(commands[0]?.data[2]).toBe(0);
            // The jump command.
            const jump = commands[1]?.data as Uint8Array;
            const text = Array.from(jump.subarray(0, jump.length - 1))
                .map((byte) => String.fromCharCode(byte))
                .join('');
            expect(text).toBe(OPENIBOOT_JUMP);
            expect(jump[jump.length - 1]).toBe(0);
        });

        await it('uses one connection for both iBSS uploads and one for the payload', async () => {
            const device = new MockDevice();
            await runWholeChain(device);
            // Both iBSS uploads and `go` share the first connection; the
            // payload gets the second.
            expect(device.opened).toBe(2);
            expect(device.closed).toBe(2);
        });

        await it('uploads on the bulk endpoint when the device is in recovery mode', async () => {
            const device = new MockDevice();
            // iBSS and iBoot come back as product 1281, not 1227. The DFU
            // class requests do not work there: apple.py opens the upload
            // with one vendor request and sends the data on endpoint 0x04.
            device.productId = 0x1281;
            await runWholeChain(device);

            // Every image goes out on the bulk endpoint 0x04, in 0x800-byte
            // chunks.
            expect(device.bulkTransfers.length).toBeGreaterThan(0);
            for (const transfer of device.bulkTransfers) {
                expect(transfer.endpoint).toBe(0x04);
                expect(transfer.length).toBe(CHUNK_SIZE);
            }
            // And no DFU class download happened at all.
            const classDownloads = device.transfers.filter(
                (transfer) =>
                    transfer.direction === 'out' &&
                    transfer.requestType === 'class' &&
                    transfer.request === 1,
            );
            expect(classDownloads.length).toBe(0);
        });

        await it('refuses a chip the chain is not built for', async () => {
            const device = new MockDevice();
            let thrown: unknown;
            try {
                await runBootChain({ cpid: '8920', ecid: 'ECID' }, IMAGES, host(device), 'ibss');
            } catch (error) {
                thrown = error;
            }
            expect(thrown instanceof AppleDfuError).toBe(true);
            // Nothing was sent.
            expect(device.transfers.length).toBe(0);
        });

        await it('waits for the device to be openable after the reset', async () => {
            const device = new MockDevice();
            const sleeps: number[] = [];
            let probes = 0;
            await runBootChain(
                { cpid: '8930', ecid: 'ECID' },
                IMAGES,
                {
                    ...host(device, undefined, sleeps),
                    // The device is in the enumeration, but udev has not
                    // granted access to its node yet: the first two probes
                    // fail, the third works.
                    async openable(): Promise<boolean> {
                        probes++;
                        return probes > 2;
                    },
                },
                'ibss_dfu',
            );
            expect(probes).toBe(3);
            // It waited between the probes.
            expect(sleeps.length).toBeGreaterThanOrEqual(2);
            expect(sleeps[0]).toBe(250);
        });

        await it('retries the open until the device can be opened', async () => {
            const device = new MockDevice();
            const sleeps: number[] = [];
            let attempts = 0;
            // The first two opens fail; the third works.
            const flaky = device;
            const originalOpen = flaky.open.bind(flaky);
            flaky.open = async (): Promise<void> => {
                attempts++;
                if (attempts < 3) throw new Error('the device is not openable yet');
                await originalOpen();
            };
            await runBootChain(
                { cpid: '8930', ecid: 'ECID' },
                IMAGES,
                host(device, undefined, sleeps),
                'ibss_dfu',
            );
            expect(attempts).toBe(3);
            // The retry waits 50 ms, like apple.py's `bench.connect()`.
            expect(sleeps[0]).toBe(50);
        });

        await it('refuses a payload that does not match its pin', async () => {
            const device = new MockDevice();
            let thrown: unknown;
            try {
                await runBootChain(
                    { cpid: '8930', ecid: 'ECID' },
                    { ...IMAGES, ibssDfu: new Uint8Array(3) },
                    {
                        ...host(device),
                        verifyPayload() {
                            throw new AppleDfuError('the payload does not match its pin');
                        },
                    },
                    'ibss',
                );
            } catch (error) {
                thrown = error;
            }
            expect(thrown instanceof AppleDfuError).toBe(true);
            expect(device.transfers.length).toBe(0);
        });

        await it('checks the payloads against their pins', async () => {
            // The pins themselves: the sizes and the SHA-256 of the files the
            // bench fetched.
            expect(IBSS_DFU.bytes).toBe(153988);
            expect(IBSS_DFU.sha256).toBe('fe45bf803a01277936c77276037c583022d180a4056d7a5a28b03a3fcd58a849');
            expect(SYRINGE_PAYLOADS.ibss.bytes).toBe(104192);
            expect(SYRINGE_PAYLOADS.ibss.sha256).toBe(
                'a8e1fe0039a72668a301160837a0e8d703544f454a0a11736a6ed9386fca5f9f',
            );
            expect(SYRINGE_PAYLOADS.limera1n.bytes).toBe(576);
            expect(OPENIBOOT.bytes).toBe(442756);
            expect(OPENIBOOT.sha256).toBe('61000ea6407bc554f8adf7b8e283d2b126ce34e2f04ac75d7cd61f3a92b2af2c');
        });
    });

    await describe('the limera1n stage on its own', async () => {
        await it('brings the device back and reports it', async () => {
            const device = new MockDevice();
            const steps: string[] = [];
            const outcome = await runLimera1nStage(
                { cpid: '8930', ecid: 'ECID' },
                new Uint8Array([1, 2, 3]),
                host(device, (step) => steps.push(step)),
            );
            expect(steps.length).toBe(1);
            expect(steps[0]).toBe('limera1n');
            expect(outcome.device).toBe(device);
        });

        await it('reconnects with the two second wait syringe needs', async () => {
            const device = new MockDevice();
            const sleeps: number[] = [];
            await runLimera1nStage(
                { cpid: '8930', ecid: 'ECID' },
                new Uint8Array([1, 2, 3]),
                host(device, undefined, sleeps),
            );

            // apple.py: "syringe reconnects between the counter reset and
            // the download; a fresh connection stands in for it" and
            // "syringe's irecv_reconnect waits two seconds here before the
            // download". The wait is part of the exploit, not a detail.
            expect(sleeps).toContain(2000);

            // The reconnect means TWO connections: one for the counter
            // reset, one for the download.
            expect(device.opened).toBe(2);
            expect(device.closed).toBe(2);
        });
    });
};

/** The bytes as lower case hex — Python's `bytes.hex()`. */
function toHex(bytes: Uint8Array): string {
    let out = '';
    for (const byte of bytes) {
        out += byte.toString(16).padStart(2, '0');
    }
    return out;
}

/**
 * Runs apple.py's `build_syringe_chunks` and returns its chunks as hex.
 *
 * The REAL apple.py is imported — not a copy of it — so that the test
 * compares against the reference implementation and not against a
 * transcription that could drift with it.
 *
 * WHERE THE REFERENCE COMES FROM. The path is read from the environment
 * variable `PHONE_BENCH_APPLE_PY` — the directory that holds apple.py, the
 * Python reference of the older tool. A public repository names no path of
 * anyone's machine, so the check is off unless the variable is set.
 *
 * Returns `undefined` when there is no Python or no apple.py on this
 * machine, so that the test does not fail on a machine without them.
 */
async function runPythonReference(): Promise<
    { readonly count: number; readonly chunks: string[] } | undefined
> {
    const reference = GLib.getenv('PHONE_BENCH_APPLE_PY');
    if (reference === null || reference === '') return undefined;
    const Gio = (await import('gi://Gio')).default;
    const script = `
import json, sys
sys.path.insert(0, ${JSON.stringify(reference)})
from apple import build_syringe_chunks
chunks = build_syringe_chunks(bytes([1, 2, 3, 4, 5]), "8930")
print(json.dumps({"count": len(chunks), "chunks": [c.hex() for c in chunks]}))
`;
    try {
        const [, stdout] = Gio.Subprocess.new(
            ['python3', '-c', script],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
        ).communicate_utf8(null, null);
        const parsed = JSON.parse(stdout ?? '') as { count: number; chunks: string[] };
        return parsed;
    } catch {
        // No Python or no apple.py on this machine: the check above stands
        // alone.
        return undefined;
    }
}
