// Finds the Xiaomi phone in fastboot or in Android, and brings it from there
// into its bootloader.

import { confirmationPhrase } from '@phone-bench/core';

import { unlock } from './device.js';
import type { DeviceContext } from './device.js';
import { DEFAULT_PRODUCT, LEASE_ID, XiaomiDeviceError, findDevice } from './fastboot.js';
import { fastbootSerials, getvar, realFastboot } from '../fastboot.js';
import type { Fastboot } from '../fastboot.js';
import { parseAdbDevices } from '../systems/adb.js';
import { systemsContext } from '../systems/seams.js';
import type { SystemsContext } from '../systems/seams.js';

const ADB_MS = 20_000;
/** A Mi 10T Pro needs 12 s from Android to fastboot. */
const RESTART_MS = 90_000;

export interface FoundPhone {
    readonly serial: string;
    readonly product: string;
    readonly link: 'fastboot' | 'adb';
}

/** The phone that is `product`: in fastboot, or else in a running Android with USB debugging. */
export async function locatePhone(
    product: string,
    serial?: string,
    fastboot: Fastboot = realFastboot,
    context: SystemsContext = systemsContext(),
): Promise<FoundPhone> {
    const inFastboot = fastbootSerials(fastboot).some(
        (one) => (serial ?? one) === one && getvar(fastboot, one, 'product') === product,
    );
    if (inFastboot) return { ...findDevice(fastboot, serial, product), link: 'fastboot' };

    const listing = await context.adb.session(() =>
        context.adb.run(['devices', '-l'], { timeoutMs: ADB_MS }),
    );
    const all = parseAdbDevices(listing.stdout).filter((one) => (serial ?? one.serial) === one.serial);
    const phones = all.filter(({ device, state }) => device === product && state === 'device');
    if (phones.length > 1) {
        throw new XiaomiDeviceError(`${phones.length} phones are ${product}; choose one with --serial`);
    }
    if (phones[0] !== undefined) return { serial: phones[0].serial, product, link: 'adb' };
    throw new XiaomiDeviceError(
        all.some(({ state }) => state === 'unauthorized')
            ? 'the phone does not trust this computer yet: allow USB debugging on its screen, then try again'
            : `no ${product} found: connect it with Android running and USB debugging allowed, ` +
                  'or boot it with Power + Volume down',
    );
}

/** Restarts a phone that runs Android into fastboot, and waits for it there. Erases nothing. */
export async function restartIntoFastboot(
    { serial, product, link }: FoundPhone,
    fastboot: Fastboot = realFastboot,
    context: SystemsContext = systemsContext(),
): Promise<void> {
    if (link === 'fastboot') return;
    const { adb, clock } = context;
    await context.lease(LEASE_ID, `phone-bench xiaomi restart ${product}`, async () => {
        const result = await adb.session(() =>
            adb.run(['-s', serial, 'reboot', 'bootloader'], { timeoutMs: ADB_MS }),
        );
        if (!result.ok) {
            throw new XiaomiDeviceError(
                `the restart into fastboot failed: ${result.stderr.trim().slice(-300)}`,
            );
        }
        const end = clock.now() + RESTART_MS;
        while (!fastbootSerials(fastboot).includes(serial)) {
            if (clock.now() > end) {
                throw new XiaomiDeviceError(
                    'the phone did not show up in fastboot; plug it in again, or boot it with Power + Volume down',
                );
            }
            await clock.sleep(1000);
        }
    });
}

/** What a call without a person at the terminal takes. */
export interface UnlockCall {
    readonly serial?: string;
    readonly product?: string;
    readonly zone?: string;
    readonly newToken?: boolean;
    /** The `confirm` of the plan that a call without it returns. */
    readonly confirm?: string;
}

/**
 * The whole unlock for a caller that is no terminal. Without `confirm` it only
 * says what it would do. The text names the serial, so nobody can guess it or
 * use it for another phone.
 */
export async function unlockByCall(
    call: UnlockCall,
    device: Partial<DeviceContext> = {},
    systems: SystemsContext = systemsContext(),
): Promise<Record<string, unknown>> {
    const { fastboot = realFastboot } = device;
    const found = await locatePhone(call.product ?? DEFAULT_PRODUCT, call.serial, fastboot, systems);
    const { serial, product, link } = found;
    const confirm = `${confirmationPhrase(product)} ${serial}`;
    if (call.confirm === undefined) {
        return {
            dry_run: true,
            ...found,
            erases_user_data: true,
            steps: [...(link === 'adb' ? ['restart into fastboot'] : []), 'unlock', 'restart'],
            confirm,
        };
    }
    if (call.confirm !== confirm) {
        throw new XiaomiDeviceError(
            `not confirmed: unlocking erases ALL data; the confirmation is '${confirm}'`,
        );
    }
    await restartIntoFastboot(found, fastboot, systems);
    const { zone, newToken } = call;
    return unlock({ serial, product, zone, newToken, confirm: confirmationPhrase(product) }, device);
}
