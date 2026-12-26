// The computer behind the app. This file alone calls `@phone-bench/host`, which needs GJS; a file
// `platform.web.ts` beside it answers the same names in a browser.

import GLib from 'gi://GLib?version=2.0';

import { InstallError, PHONE_MODELS, PROVIDERS, _ } from '@phone-bench/core';
import {
    SYSFS_USB,
    listInterfaces,
    listUsb,
    portLease,
    realSystems,
    unlockByCall,
    withLease,
} from '@phone-bench/host';
import type { BusDevice } from '@phone-bench/host';

import { UNLOCKABLE } from './phone-view.js';
import type { Bench, DetectedPhone, UnlockResult } from './systems-api.js';

export { HARDWARE_PAGE, initI18n } from '@phone-bench/host';

/** Class, subclass and protocol of a fastboot interface. */
const FASTBOOT = 'ff/42/03';

export const isFastboot = (device: BusDevice): boolean =>
    listInterfaces(device).some(({ type }) => type === FASTBOOT);

/** PHONE_BENCH_DEMO=1 plays the phones and their installs; the devices of the person stay out of it. */
export const demoWanted = (): boolean => GLib.getenv('PHONE_BENCH_DEMO') === '1';

/** Another directory in PHONE_BENCH_SYSFS_USB plays a bus without a device, for a demo or a screenshot. */
export function readBus(demo: boolean): BusDevice[] {
    const played = GLib.getenv('PHONE_BENCH_SYSFS_USB');
    return demo && played === null ? [] : listUsb(played ?? SYSFS_USB);
}

/** Holds the port, so that the page of the phone does not talk to it meanwhile. */
function unlockPhone({ port, facts, match }: DetectedPhone): Promise<UnlockResult> {
    // Without it the call would take whatever phone is there.
    if (facts.serial === undefined) throw new InstallError(_('the phone does not say its serial number'));
    const call = {
        serial: facts.serial,
        ...(match.kind === 'exact' && { product: UNLOCKABLE[match.model.codename] }),
    };
    return withLease(portLease(port), 'phone-bench app: unlock', async () => {
        const plan = await unlockByCall(call);
        const here = listUsb(SYSFS_USB).some(({ name, serial }) => name === port && serial === facts.serial);
        if (plan.serial !== facts.serial || !here) {
            throw new InstallError(_('another phone is on the cable now; the bench does not write to it'));
        }
        const record = await unlockByCall({ ...call, confirm: String(plan.confirm) });
        const text = [record.next, record.description, record.hint, record.note].filter(Boolean).join(' ');
        return { unlocked: record.unlocked === true, text };
    });
}

export const realBench = (): Bench => ({
    backend: realSystems(),
    models: PHONE_MODELS,
    systems: PROVIDERS.map(({ info }) => info),
    unlock: unlockPhone,
    demo: false,
});
