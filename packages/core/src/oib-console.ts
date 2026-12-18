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
    transferIn?(endpointNumber: number, length: number): Promise<{ data?: DataView; status: 'ok' | 'stall' | 'babble' }>;
    transferOut?(endpointNumber: number, data: BufferSource): Promise<{ bytesWritten: number; status: 'ok' | 'stall' | 'babble' }>;
}

/** What went into the console. */
export interface OibUpload {
    /** The bytes that went in. */
    readonly bytes: number;
    /** The address they went to. */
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
 * The instructions are the little endian encodings of
 *
 *   mov r0, #0            00 00 a0 e3
 *   mov r1, #0            00 00 a1 e3
 *   ldr r2, =0x0f000000   0f 00 0f e5
 *   ldr r3, =0x04000000   00 00 04 e5
 *   bx r3                13 ff 2f e1
 */
export const OIB_KEXEC_STUB = new Uint8Array([
    0x00, 0x00, 0xa0, 0xe3, // mov r0, #0
    0x00, 0x00, 0xa1, 0xe3, // mov r1, #0
    0x0f, 0x00, 0x0f, 0xe5, // ldr r2, =0x0f000000
    0x00, 0x00, 0x04, 0xe5, // ldr r3, =0x04000000
    0x13, 0xff, 0x2f, 0xe1, // bx r3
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
 */
export function buildOibEntryStub(
    zimageAddress: number = OIB_ZIMAGE_ADDRESS,
    dtbAddress: number = OIB_DTB_ADDRESS,
): Uint8Array<ArrayBuffer> {
    const stub = new Uint8Array(OIB_KEXEC_STUB);
    const view = new DataView(stub.buffer);
    // `ldr r2, =<address>` — the literal pool value, little endian.
    view.setUint32(8, dtbAddress, true);
    // `ldr r3, =<address>`
    view.setUint32(12, zimageAddress, true);
    return stub;
}

/** The hooks the console needs from the host around it. */
export interface OibConsoleHost {
    /** Waits a moment. */
    sleep(milliseconds: number): Promise<void>;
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

    constructor(device: OibDevice, host: OibConsoleHost) {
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
                throw new Error(
                    `the openiBoot console took ${result.bytesWritten} of ${chunk.length} bytes`,
                );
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
     */
    async sendFile(data: Uint8Array<ArrayBuffer>, address: number): Promise<OibUpload> {
        await this.command(`sendfile 0x${address.toString(16).padStart(8, '0')} ${data.length}`);
        // The console needs a moment to open its receive window before the
        // data arrives.
        await this.#host.sleep(OIB_COMMAND_TIMEOUT_MS);
        await this.write(data);
        this.#host.onStep?.({ step: 'sendfile', result: `ok (${data.length} bytes to 0x${address.toString(16)})` });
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
