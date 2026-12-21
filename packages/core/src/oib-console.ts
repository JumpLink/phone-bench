// The openiBoot USB console: the OiBC protocol, over the WebUSB API.
//
// WHAT THIS IS. After the boot chain the device is not Apple's any more:
// it comes back as 0525:1280, the openiBoot console, and the console is the
// way to a Linux kernel. The console speaks a line protocol on two bulk
// endpoints — 0x02 out, 0x81 in — and a file goes out as a `sendfile`
// command followed by the file's bytes.
//
// WHY IT IS HERE AND NOT IN THE HOST. The protocol is the part that has to
// be byte-exact: the command syntax, the chunk size and the order of the
// command and the data. The host is the part that reaches for the machine:
// the USB enumeration and the file system.
//
// THE SEAM. `OibDevice` is the part of the WebUSB API the console needs.
// The console never enumerates devices itself — the host finds the console
// and hands it over.
//
// THE PARSING RULE OF THE CONSOLE. openiBoot parses only the FIRST LINE of
// each USB packet and drops the rest. Two commands sent back to back are
// therefore garbled: the second one arrives as file data. Every command
// needs its own moment, and the caller gets that moment from `settle`.

/** The vendor id of the openiBoot console. */
export const OIB_VENDOR_ID = 0x0525;

/** The product id of the openiBoot console. */
export const OIB_PRODUCT_ID = 0x1280;

/** The bulk endpoint the console takes its data on. */
export const OIB_SEND_ENDPOINT = 0x02;

/** The bulk endpoint the console answers on. */
export const OIB_RECV_ENDPOINT = 0x81;

/** How many bytes one bulk transfer moves. */
export const OIB_CHUNK_SIZE = 0x1000;

/** How long the console waits before it answers a command. */
export const OIB_COMMAND_TIMEOUT_MS = 500;

/** The part of the WebUSB API the console needs. */
export interface OibDevice {
    readonly vendorId: number;
    readonly productId: number;
    open(): Promise<void>;
    close(): Promise<void>;
    claimInterface(interfaceNumber: number): Promise<void>;
    releaseInterface(interfaceNumber: number): Promise<void>;
    transferIn?(
        endpointNumber: number,
        length: number,
    ): Promise<{ data?: DataView; status: 'ok' | 'stall' | 'babble' }>;
    transferOut?(
        endpointNumber: number,
        data: BufferSource,
    ): Promise<{ bytesWritten: number; status: 'ok' | 'stall' | 'babble' }>;
}

/** What went into the console. */
export interface OibUpload {
    /** The bytes that went in. */
    readonly bytes: number;
    /** The address they went to. */
    readonly address: number;
}

/** One file for the console: the bytes and the address they go to. */
export interface OibFile {
    /** The bytes of the file. */
    readonly data: Uint8Array<ArrayBuffer>;
    /** The RAM address the file goes to. */
    readonly address: number;
}

/**
 * The entry stub between openiBoot and the Linux zImage.
 *
 * openiBoot's `go` arrives with the MMU and the caches off, and the Linux
 * kernel wants three registers set: `r0` zero, `r1` the machine type (which
 * the kernel ignores when `r2` holds a device tree) and `r2` the address of
 * the device tree. The stub is 20 bytes of ARM code that does exactly that
 * and branches into the kernel.
 *
 * The addresses are the ones the iPhone 4 boot uses: the device tree at
 * 0x0f000000 and the kernel at 0x04000000 — below 128 MiB, so the kernel's
 * PHYS_OFFSET is zero and it sees all 512 MiB.
 *
 * THE INSTRUCTIONS ARE `mov`, NOT `ldr`. The obvious spelling of a 32-bit
 * constant in ARM is `ldr r2, =0x0f000000`, but that is a LITERAL POOL
 * LOAD: the value lives in a pool after the code, and the stub has no
 * room for one. The assembler knows this and picks the other form, `mov
 * r2, #0x0f000000`, whose immediate is an 8-bit value rotated by a
 * multiple of two — and 0x0f000000 is 0x0f rotated by 24. The bytes below
 * are what `arm-none-eabi-as` produces for `n90/stub.S`, and the proven
 * boot works with exactly them.
 *
 *   mov r0, #0            e3a00000
 *   mov r1, #0            e3a01000
 *   mov r2, #0x0f000000   e3a0240f
 *   mov r3, #0x04000000   e3a03301
 *   bx r3                e12fff13
 */
export const OIB_KEXEC_STUB = new Uint8Array([
    0x00,
    0x00,
    0xa0,
    0xe3, // mov r0, #0
    0x00,
    0x10,
    0xa0,
    0xe3, // mov r1, #0
    0x0f,
    0x24,
    0xa0,
    0xe3, // mov r2, #0x0f000000
    0x01,
    0x33,
    0xa0,
    0xe3, // mov r3, #0x04000000
    0x13,
    0xff,
    0x2f,
    0xe1, // bx r3
]);

/** Where the device tree goes. */
export const OIB_DTB_ADDRESS = 0x0f000000;

/** Where the kernel goes. */
export const OIB_ZIMAGE_ADDRESS = 0x04000000;

/** Where the entry stub goes. */
export const OIB_STUB_ADDRESS = 0x0d000000;

/**
 * Builds the entry stub for a kernel and a device tree.
 *
 * The stub is the same 20 bytes as `OIB_KEXEC_STUB` unless the addresses
 * differ: the caller can put the kernel and the device tree anywhere, and
 * the stub follows them.
 *
 * THE ADDRESSES ARE PATCHED INTO THE `mov` IMMEDIATES. `mov` holds an
 * 8-bit value rotated by a multiple of two, so an address that does not
 * fit that form cannot be patched in — it needs the assembler's own
 * encoding. The addresses the iPhone 4 boot uses both fit (0x0f000000 is
 * 0x0f rotated by 24, 0x04000000 is 0x04 rotated by 24), and the ones
 * this function is used with fit too.
 */
export function buildOibEntryStub(
    zimageAddress: number = OIB_ZIMAGE_ADDRESS,
    dtbAddress: number = OIB_DTB_ADDRESS,
): Uint8Array<ArrayBuffer> {
    const stub = new Uint8Array(OIB_KEXEC_STUB);
    const view = new DataView(stub.buffer);
    // `mov r2, #<device tree>` — the device tree goes into r2.
    const r2 = encodeMovImmediate(dtbAddress, 2);
    // `mov r3, #<kernel>` — the kernel goes into r3, and `bx r3` jumps there.
    const r3 = encodeMovImmediate(zimageAddress, 3);
    if (r2 === undefined || r3 === undefined) {
        throw new Error(
            `the entry stub cannot hold the addresses 0x${dtbAddress.toString(16)} and 0x${zimageAddress.toString(16)}`,
        );
    }
    view.setUint32(8, r2, true);
    view.setUint32(12, r3, true);
    return stub;
}

/**
 * The `mov` immediate of an ARM data-processing instruction.
 *
 * ARM encodes an 8-bit value rotated right by an even multiple of two: the
 * immediate is `imm8 ROR (rotate * 2)`. Only the values that fit that form
 * can be put into a `mov`, and the address 0x0f000000 does: 0x0f rotated
 * by 8 gives 0x0f000000.
 *
 * The instruction is `cond | 001 | 1 | S | Rn | Rd | rotate | imm8`. For
 * `mov rD, #imm` that is `0xe3a0` + the destination register in bits 15:12
 * + the rotation in bits 11:8 + the byte in bits 7:0 — with `Rn` zero and
 * `S` clear.
 */
function encodeMovImmediate(value: number, destination: number): number | undefined {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) return undefined;
    for (let rotation = 0; rotation < 16; rotation++) {
        // The byte that is rotated LEFT by `rotation * 2` to give the value
        // back — the inverse of the rotation the encoding means.
        const byte = rotateLeft32(value, rotation * 2) & 0xff;
        // The rotation has to be the SMALLEST one that gives the value
        // back: a bigger rotation of the same byte gives the same number.
        if (rotateRight32(byte, rotation * 2) !== value >>> 0) continue;
        return 0xe3a00000 | (destination << 12) | (rotation << 8) | byte;
    }
    return undefined;
}

/** Rotates a 32-bit value right by the given number of bits. */
function rotateRight32(value: number, bits: number): number {
    const n = bits & 31;
    if (n === 0) return value >>> 0;
    return ((value >>> n) | (value << (32 - n))) >>> 0;
}

/** Rotates a 32-bit value left by the given number of bits. */
function rotateLeft32(value: number, bits: number): number {
    const n = bits & 31;
    if (n === 0) return value >>> 0;
    return ((value << n) | (value >>> (32 - n))) >>> 0;
}

/**
 * The hooks the console needs from the host around it.
 *
 * The console needs NOTHING from the host to talk to the device — that is
 * what the alignment with apple.py brought: the proven path does not wait
 * between the command and the file, so there is nothing to sleep for. The
 * hook is there for the caller that wants to report the steps.
 */
export interface OibConsoleHost {
    /** Reports what happened. */
    onStep?(step: { readonly step: string; readonly result: string }): void;
}

/**
 * The openiBoot console, open and ready to talk.
 *
 * The console is claimed for interface 0 and released when the connection
 * closes.
 */
export class OibConsole {
    readonly #device: OibDevice;
    readonly #host: OibConsoleHost;
    #open = false;

    constructor(device: OibDevice, host: OibConsoleHost = {}) {
        this.#device = device;
        this.#host = host;
    }

    /** The device this console talks to. */
    get device(): OibDevice {
        return this.#device;
    }

    /** Whether the console is currently open. */
    get isOpen(): boolean {
        return this.#open;
    }

    /** Opens the console and claims its interface. */
    async open(): Promise<void> {
        if (this.#open) return;
        await this.#device.open();
        try {
            await this.#device.claimInterface(0);
        } catch (error) {
            await this.#device.close();
            throw new Error(`cannot claim the openiBoot USB interface: ${describe(error)}`);
        }
        this.#open = true;
    }

    /** Releases the interface and closes the device. */
    async close(): Promise<void> {
        if (!this.#open) return;
        this.#open = false;
        try {
            await this.#device.releaseInterface(0);
        } catch {
            // The device may be gone; the close below still runs.
        }
        await this.#device.close();
    }

    /**
     * One bulk transfer out.
     *
     * The console takes its data on endpoint 0x02, in chunks of at most
     * 0x1000 bytes.
     */
    async write(data: Uint8Array<ArrayBuffer>): Promise<void> {
        const transferOut = this.#device.transferOut;
        if (transferOut === undefined) {
            throw new Error('this device cannot write to a bulk endpoint');
        }
        for (let start = 0; start < data.length; start += OIB_CHUNK_SIZE) {
            const chunk = data.slice(start, start + OIB_CHUNK_SIZE);
            const result = await transferOut.call(this.#device, OIB_SEND_ENDPOINT, chunk);
            if (result.bytesWritten !== chunk.length) {
                throw new Error(`the openiBoot console took ${result.bytesWritten} of ${chunk.length} bytes`);
            }
        }
    }

    /**
     * One bulk transfer in.
     *
     * A timeout is NOT an error here: the console answers when it has
     * something to say and stays quiet otherwise, and the quiet is what
     * `drain` waits for.
     */
    async read(length: number = OIB_CHUNK_SIZE): Promise<Uint8Array> {
        const transferIn = this.#device.transferIn;
        if (transferIn === undefined) {
            throw new Error('this device cannot read from a bulk endpoint');
        }
        try {
            const result = await transferIn.call(this.#device, OIB_RECV_ENDPOINT, length);
            const data = result.data;
            if (data === undefined) return new Uint8Array(0);
            return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        } catch {
            // The transfer timed out: the console had nothing to say.
            return new Uint8Array(0);
        }
    }

    /**
     * Sends one command line.
     *
     * The line ends with a newline, and nothing else follows it in the same
     * packet: the console parses the first line of a packet and drops the
     * rest.
     */
    async command(text: string): Promise<void> {
        const bytes = new Uint8Array(text.length + 1);
        for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0x7f;
        bytes[text.length] = 0x0a;
        await this.write(bytes);
    }

    /**
     * Sends a file to an address.
     *
     * The command comes first, then the data — and the two must not share a
     * packet, or the console eats the first bytes of the file.
     *
     * NO PAUSE BETWEEN THE COMMAND AND THE DATA. apple.py sends the
     * command and the bytes straight after each other, and that is what
     * works on the hardware: the console has already read the whole
     * command line by the time the next packet arrives.
     */
    async sendFile(data: Uint8Array<ArrayBuffer>, address: number): Promise<OibUpload> {
        await this.command(`sendfile 0x${address.toString(16).padStart(8, '0')} ${data.length}`);
        await this.write(data);
        this.#host.onStep?.({
            step: 'sendfile',
            result: `ok (${data.length} bytes to 0x${address.toString(16)})`,
        });
        return { bytes: data.length, address };
    }

    /**
     * Jumps to an address.
     *
     * After the jump the console is GONE: the device stops answering and
     * the USB device disappears, because whatever was jumped to owns the
     * hardware now.
     */
    async jump(address: number): Promise<void> {
        await this.command(`go 0x${address.toString(16).padStart(8, '0')}`);
        this.#host.onStep?.({ step: 'go', result: `0x${address.toString(16)}` });
    }

    /**
     * Uploads the files of a kernel boot, in apple.py's order.
     *
     * THIS IS apple.py's `oib()`, STEP FOR STEP. The order of the three
     * files is not arbitrary: the device tree goes first because the
     * kernel's entry stub reads it, the kernel goes second and the entry
     * stub last, right before the jump.
     *
     * THE DRAIN IS NOT OPTIONAL. apple.py reads the console's output until
     * it is quiet BEFORE the first file and AGAIN after every file. The
     * console answers the banner and the echo of every command, and
     * without the drain those answers sit in the console's receive buffer
     * while the next command is sent — openiBoot parses only the first
     * line of a packet and drops the rest, so a command that arrives
     * behind unread output is garbled or eaten as file data.
     *
     * A file that comes back with an error is not a failure of the whole
     * upload: apple.py sends all of them and reports what the console
     * said, and the drain in between is where that report comes from.
     */
    async upload(files: readonly OibFile[]): Promise<string> {
        let output = await this.drain();
        for (const file of files) {
            await this.sendFile(file.data, file.address);
            output += await this.drain();
        }
        return output;
    }

    /**
     * Reads the console's output until it is quiet.
     *
     * The console answers when it has something to say and stays quiet
     * otherwise, so a transfer that times out is the end of the output —
     * not an error.
     */
    async drain(idleMs: number = OIB_COMMAND_TIMEOUT_MS, limit: number = 1 << 20): Promise<string> {
        const collected: number[] = [];
        while (collected.length < limit) {
            const part = await this.read(OIB_CHUNK_SIZE);
            if (part.length === 0) break;
            collected.push(...part);
        }
        return new TextDecoder('utf-8').decode(new Uint8Array(collected));
    }
}

/** Describes an unknown thrown value. */
function describe(error: unknown): string {
    if (error instanceof Error) return error.message;
    return String(error);
}
