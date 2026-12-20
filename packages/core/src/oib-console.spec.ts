// The tests of the openiBoot console.
//
// The console is checked against a MOCK device that records every bulk
// transfer in order — the endpoint, the bytes and their length. That is
// what makes the protocol checkable: the bytes that go out in the real
// thing are the bytes the test asserts.

import { describe, expect, it } from '@gjsify/unit';

import {
    buildOibEntryStub,
    OIB_CHUNK_SIZE,
    OIB_DTB_ADDRESS,
    OIB_KEXEC_STUB,
    OIB_PRODUCT_ID,
    OIB_RECV_ENDPOINT,
    OIB_SEND_ENDPOINT,
    OIB_STUB_ADDRESS,
    OIB_VENDOR_ID,
    OIB_ZIMAGE_ADDRESS,
    OibConsole,
} from './oib-console.js';
import type { OibDevice } from './oib-console.js';

/** One bulk transfer the mock console was asked for. */
interface RecordedTransfer {
    readonly direction: 'in' | 'out';
    readonly endpoint: number;
    readonly length: number;
    readonly data: Uint8Array;
}

/**
 * A mock console device.
 *
 * The IN transfers answer with whatever the test put into `incoming`, and
 * an empty answer when there is none — which is what a quiet console looks
 * like.
 */
class MockOibDevice implements OibDevice {
    readonly vendorId = OIB_VENDOR_ID;
    readonly productId = OIB_PRODUCT_ID;
    readonly transfers: RecordedTransfer[] = [];
    /** What the console answers with, chunk by chunk. */
    incoming: Uint8Array[] = [];
    opened = 0;
    closed = 0;
    claimed: number[] = [];
    released: number[] = [];

    async open(): Promise<void> {
        this.opened++;
    }

    async close(): Promise<void> {
        this.closed++;
    }

    async claimInterface(interfaceNumber: number): Promise<void> {
        this.claimed.push(interfaceNumber);
    }

    async releaseInterface(interfaceNumber: number): Promise<void> {
        this.released.push(interfaceNumber);
    }

    async transferIn(endpointNumber: number, length: number): Promise<{ data?: DataView; status: 'ok' | 'stall' | 'babble' }> {
        const data = this.incoming.shift() ?? new Uint8Array(0);
        this.transfers.push({
            direction: 'in',
            endpoint: endpointNumber,
            length: data.length,
            data,
        });
        const buffer = new ArrayBuffer(data.length);
        new Uint8Array(buffer).set(data);
        return { data: new DataView(buffer), status: 'ok' };
    }

    async transferOut(
        endpointNumber: number,
        data: BufferSource,
    ): Promise<{ bytesWritten: number; status: 'ok' | 'stall' | 'babble' }> {
        const bytes = new Uint8Array(
            data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer),
        );
        this.transfers.push({
            direction: 'out',
            endpoint: endpointNumber,
            length: bytes.length,
            data: bytes,
        });
        return { bytesWritten: bytes.length, status: 'ok' };
    }
}

/** The host the console needs: a place to report what happened. */
function host(): { steps: string[]; onStep: (step: { step: string; result: string }) => void } {
    const steps: string[] = [];
    return { steps, onStep: (step) => steps.push(`${step.step} -> ${step.result}`) };
}

/** The bytes of the console's output, as text. */
function text(transfer: RecordedTransfer): string {
    return new TextDecoder('utf-8').decode(transfer.data);
}

/** The bytes as a hex string, for a comparison with known bytes. */
function toHex(bytes: Uint8Array): string {
    return Array.from(bytes)
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
}

/**
 * The value a `mov` instruction holds.
 *
 * The instruction is `e3a0` + the destination register + the rotation in
 * bits 11:8 + the byte in bits 7:0, and the value is that byte rotated
 * right by twice the rotation.
 */
function movImmediate(stub: Uint8Array, offset: number): number {
    const instruction = new DataView(stub.buffer, stub.byteOffset).getUint32(offset, true);
    const rotation = (instruction >>> 8) & 0x0f;
    const byte = instruction & 0xff;
    const bits = rotation * 2;
    if (bits === 0) return byte >>> 0;
    return ((byte >>> bits) | (byte << (32 - bits))) >>> 0;
}

export default async () => {
    await describe('the openiBoot console', async () => {
        await it('claims interface 0 when it opens and releases it when it closes', async () => {
            const device = new MockOibDevice();
            const console_ = new OibConsole(device, host());
            await console_.open();
            expect(device.claimed).toStrictEqual([0]);
            expect(console_.isOpen).toBe(true);
            await console_.close();
            expect(device.released).toStrictEqual([0]);
            expect(console_.isOpen).toBe(false);
        });

        await it('sends a command line on endpoint 0x02, ending in a newline', async () => {
            const device = new MockOibDevice();
            const console_ = new OibConsole(device, host());
            await console_.open();
            await console_.command('echo hello');
            expect(device.transfers.length).toBe(1);
            const transfer = device.transfers[0] as RecordedTransfer;
            expect(transfer.direction).toBe('out');
            expect(transfer.endpoint).toBe(OIB_SEND_ENDPOINT);
            expect(text(transfer)).toBe('echo hello\n');
        });

        await it('sends the command of a file before the file, and never in one packet', async () => {
            const device = new MockOibDevice();
            const console_ = new OibConsole(device, host());
            await console_.open();
            const file = new Uint8Array([1, 2, 3, 4, 5]);
            await console_.sendFile(file, 0x10000000);
            expect(device.transfers.length).toBe(2);
            const first = device.transfers[0] as RecordedTransfer;
            const second = device.transfers[1] as RecordedTransfer;
            expect(text(first)).toBe('sendfile 0x10000000 5\n');
            expect(second.length).toBe(5);
            expect(Array.from(second.data)).toStrictEqual([1, 2, 3, 4, 5]);
        });

        await it('splits a big file into chunks of 0x1000 bytes', async () => {
            const device = new MockOibDevice();
            const console_ = new OibConsole(device, host());
            await console_.open();
            const file = new Uint8Array(OIB_CHUNK_SIZE * 2 + 17);
            await console_.sendFile(file, 0x10000000);
            const out = device.transfers.filter((transfer) => transfer.direction === 'out');
            // The command, then three chunks.
            expect(out.length).toBe(4);
            expect((out[1] as RecordedTransfer).length).toBe(OIB_CHUNK_SIZE);
            expect((out[2] as RecordedTransfer).length).toBe(OIB_CHUNK_SIZE);
            expect((out[3] as RecordedTransfer).length).toBe(17);
        });

        await it('jumps with a go command', async () => {
            const device = new MockOibDevice();
            const console_ = new OibConsole(device, host());
            await console_.open();
            await console_.jump(OIB_STUB_ADDRESS);
            const transfer = device.transfers[0] as RecordedTransfer;
            expect(text(transfer)).toBe('go 0x0d000000\n');
        });

        // WHY THIS TEST. apple.py's `oib()` drains the console before the
        // first file and again after every file. The console answers the
        // banner and the echo of every command, and openiBoot parses only
        // the FIRST line of a packet — so a command that arrives behind
        // unread output is garbled or eaten as file data. That is the
        // failure the drain prevents.
        await it('drains the console before the first file and after every one', async () => {
            const device = new MockOibDevice();
            const console_ = new OibConsole(device, host());
            await console_.open();
            await console_.upload([
                { data: new Uint8Array([1]), address: 0x0f000000 },
                { data: new Uint8Array([2]), address: 0x04000000 },
            ]);
            const transfers = device.transfers;
            // The drain reads first, then the command and the file of the
            // first upload, then a drain, then the second one, then a drain.
            const order = transfers.map((transfer) => {
                if (transfer.direction === 'in') return 'in';
                const line = text(transfer);
                return line.startsWith('sendfile') ? 'command' : 'file';
            });
            expect(order).toStrictEqual(['in', 'command', 'file', 'in', 'command', 'file', 'in']);
        });

        await it('sends the files of an upload in the order it was given', async () => {
            const device = new MockOibDevice();
            const console_ = new OibConsole(device, host());
            await console_.open();
            await console_.upload([
                { data: new Uint8Array([1]), address: 0x0f000000 },
                { data: new Uint8Array([2]), address: 0x04000000 },
                { data: new Uint8Array([3]), address: 0x0d000000 },
            ]);
            const commands = device.transfers
                .filter((transfer) => transfer.direction === 'out' && text(transfer).startsWith('sendfile'))
                .map((transfer) => text(transfer));
            expect(commands).toStrictEqual([
                'sendfile 0x0f000000 1\n',
                'sendfile 0x04000000 1\n',
                'sendfile 0x0d000000 1\n',
            ]);
        });

        await it('collects the output of the console while it uploads', async () => {
            const device = new MockOibDevice();
            device.incoming = [new Uint8Array([0x41]), new Uint8Array([0x42])];
            const console_ = new OibConsole(device, host());
            await console_.open();
            const output = await console_.upload([{ data: new Uint8Array([1]), address: 0x0f000000 }]);
            expect(output).toBe('AB');
        });

        await it('reads the console output until the console is quiet', async () => {
            const device = new MockOibDevice();
            device.incoming = [
                new Uint8Array([0x41, 0x42, 0x0a]),
                new Uint8Array(0),
            ];
            const console_ = new OibConsole(device, host());
            await console_.open();
            const output = await console_.drain();
            expect(output).toBe('AB\n');
        });

        await it('reads on endpoint 0x81', async () => {
            const device = new MockOibDevice();
            device.incoming = [new Uint8Array([0x41])];
            const console_ = new OibConsole(device, host());
            await console_.open();
            await console_.drain();
            const inTransfer = device.transfers.find((transfer) => transfer.direction === 'in');
            expect((inTransfer as RecordedTransfer).endpoint).toBe(OIB_RECV_ENDPOINT);
        });

        await it('treats a timeout as a quiet console, not as an error', async () => {
            const device = new MockOibDevice();
            const console_ = new OibConsole(device, host());
            await console_.open();
            // The mock answers with an empty chunk: the console had nothing.
            const output = await console_.drain();
            expect(output).toBe('');
        });
    });

    await describe('the entry stub', async () => {
        await it('is 20 bytes of ARM code', () => {
            const stub = buildOibEntryStub();
            expect(stub.length).toBe(20);
            expect(stub.length).toBe(OIB_KEXEC_STUB.length);
            expect(OIB_KEXEC_STUB.length).toBe(20);
        });

        // WHY THIS TEST. The stub was written by hand, as `ldr r2, =<addr>`
        // — a literal pool load whose pool the 20 bytes do not contain, so
        // the stub loaded garbage. The bytes below are what
        // `arm-none-eabi-as` produces for `n90/stub.S`, and the proven boot
        // uses exactly them.
        await it('is the machine code the assembler produces', () => {
            const stub = buildOibEntryStub();
            // `mov r0, #0`, `mov r1, #0`, `mov r2, #0x0f000000`,
            // `mov r3, #0x04000000`, `bx r3`.
            expect(toHex(stub)).toBe('0000a0e30010a0e30f24a0e30133a0e313ff2fe1');
        });

        await it('carries the addresses it was given', () => {
            const stub = buildOibEntryStub();
            // `mov r2, #<device tree>`
            expect(movImmediate(stub, 8)).toBe(OIB_DTB_ADDRESS);
            // `mov r3, #<kernel>`
            expect(movImmediate(stub, 12)).toBe(OIB_ZIMAGE_ADDRESS);
        });

        await it('follows the addresses the caller gives', () => {
            const stub = buildOibEntryStub(0x08000000, 0x20000000);
            expect(movImmediate(stub, 8)).toBe(0x20000000);
            expect(movImmediate(stub, 12)).toBe(0x08000000);
        });

        // WHY THIS TEST. A `mov` holds an 8-bit value rotated by a multiple
        // of two, so an address that does not fit that form cannot be put
        // into a stub at all — and the stub has no room for a literal pool.
        await it('refuses an address that a mov cannot hold', () => {
            let failed = false;
            try {
                // 0x0f000001 is 0x0f000000 with one bit too many: no
                // rotation of a byte gives it back.
                buildOibEntryStub(0x0f000001, OIB_DTB_ADDRESS);
            } catch {
                failed = true;
            }
            expect(failed).toBe(true);
        });

        await it('puts the kernel below 128 MiB, so the kernel sees all the RAM', () => {
            // The decompressor derives PHYS_OFFSET from where the zImage runs.
            // At 0x10000000 the kernel would ignore everything below 256 MiB.
            expect(OIB_ZIMAGE_ADDRESS).toBeLessThan(0x08000000);
            expect(OIB_ZIMAGE_ADDRESS).toBe(0x04000000);
            expect(OIB_DTB_ADDRESS).toBe(0x0f000000);
            expect(OIB_STUB_ADDRESS).toBe(0x0d000000);
        });
    });
};
