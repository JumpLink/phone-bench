// The M7's place on this machine: its lease, its USB state, its status.
//
// Every call that changes the phone holds the "m7" lease shared with
// scripts/phone-lease.

import GLib from 'gi://GLib';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { M7Error, _, fmt, m7UsbState } from '@phone-bench/core';
import type { M7UsbState } from '@phone-bench/core';

import { realFastboot } from '../fastboot.js';
import type { Fastboot } from '../fastboot.js';
import { withLease } from '../lease.js';
import { SYSFS_USB, listUsb } from '../sysfs-usb.js';
import { openTty, sleepSeconds } from '../tty.js';
import type { Tty } from '../tty.js';

export const M7_LEASE_ID = 'm7';

/** Where the flows touch the machine; a test replaces each part. */
export interface M7Bench {
    readonly usbState: () => M7UsbState;
    readonly openTty: (path: string) => Tty;
    readonly fastboot: Fastboot;
    /** A clock in seconds that never goes back. */
    readonly now: () => number;
    readonly sleep: (seconds: number) => Promise<void>;
    readonly lease: typeof withLease;
}

export const realM7Bench: M7Bench = {
    usbState: () => readM7UsbState(),
    openTty,
    fastboot: realFastboot,
    now: () => GLib.get_monotonic_time() / 1e6,
    sleep: sleepSeconds,
    lease: withLease,
};

/** Where the phone is, from the bus. */
export function readM7UsbState(root: string = SYSFS_USB): M7UsbState {
    const devices = existsSync(root) ? listUsb(root) : [];
    return m7UsbState(devices, ({ name }) => {
        const places = [join(root, `${name}:1.0`, 'tty'), join(root, name, `${name}:1.0`, 'tty')];
        for (const place of places.filter((path) => existsSync(path))) {
            const tty = readdirSync(place)
                .filter((entry) => entry.startsWith('ttyACM'))
                .sort()[0];
            if (tty !== undefined) return `/dev/${tty}`;
        }
        return null;
    });
}

/** The console port of the phone, or an error that says where the phone is instead. */
export function requireTty(bench: M7Bench): string {
    const { state, tty } = bench.usbState();
    if (state !== 'linux') {
        throw new M7Error(fmt(_('the M7 is not running Linux (USB state: {state})'), { state }));
    }
    if (tty === null) throw new M7Error(_('the M7 gadget has no ACM tty yet'));
    return tty;
}
