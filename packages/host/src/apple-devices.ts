// The Apple devices on this machine's USB: the sysfs inventory and the two
// machine reads the device records need (lockdown details, lease holder).
//
// The record itself is pure and lives in @phone-bench/core; this module only
// produces its inputs. The sysfs walk is apple.py's `discover()`: the same
// entry-name filter, the same vendor check, and the same `ipheth` rule that
// tells an iOS device from Apple's keyboards and mice.

import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

import {
    APPLE_VENDOR_ID,
    DFU_PRODUCT_ID,
    OPENIBOOT_PRODUCT_ID,
    OPENIBOOT_VENDOR_ID,
    RECOVERY_PRODUCT_ID,
    AppleDeviceError,
    _,
    fmt,
    statusRecord,
} from '@phone-bench/core';
import type { AppleDevice, AppleDeviceRecord, LockdownDetails } from '@phone-bench/core';

import { leaseHolder } from './lease.js';
import { programPath, runProgram } from './program.js';

/** Where the kernel lists its USB devices. */
export const SYSFS_USB = '/sys/bus/usb/devices';

/** The driver an iOS device in normal mode binds; Apple's keyboards do not. */
export const NORMAL_DRIVER = 'ipheth';

/** The port path of a USB device entry, e.g. `1-9` or `1-3.2`. */
const SYSFS_DEVICE_NAME = /^[0-9]+(?:-[0-9]+)?(?:\.[0-9]+)*$/;

/** The lockdown fields the status reads. */
export const LOCKDOWN_FIELDS = [
    'ProductType',
    'ProductVersion',
    'BuildVersion',
    'HardwareModel',
    'DeviceClass',
] as const;

/** Reads a sysfs file as text, or the empty string when it is gone. */
function text(path: string): string {
    try {
        return readFileSync(path, 'ascii').trim();
    } catch {
        return '';
    }
}

/** Reads a sysfs file as an integer, or -1 when it is gone or not a number. */
function integer(path: string, base: number): number {
    const value = Number.parseInt(text(path), base);
    return Number.isNaN(value) ? -1 : value;
}

/** Whether one interface of a device is bound to a driver. */
function hasInterfaceDriver(entry: string, name: string, driver: string): boolean {
    let children: string[];
    try {
        children = readdirSync(entry);
    } catch {
        return false;
    }
    for (const child of children) {
        if (!child.startsWith(`${name}:`)) continue;
        try {
            if (
                readlinkSync(join(entry, child, 'driver'))
                    .split('/')
                    .at(-1) === driver
            )
                return true;
        } catch {
            // The interface has no driver bound; try the next one.
        }
    }
    return false;
}

/**
 * Lists Apple devices in DFU, recovery or iOS mode without opening USB.
 *
 * `root` is a seam: the test builds a fake sysfs tree in a temporary
 * directory and never touches the machine's real one.
 */
export function discover(root: string = SYSFS_USB): AppleDevice[] {
    let names: string[];
    try {
        names = readdirSync(root).sort();
    } catch (error) {
        throw new AppleDeviceError(
            fmt(_('cannot read the USB device inventory at {path}: {error}'), {
                path: root,
                error: (error as { message?: string }).message ?? String(error),
            }),
        );
    }

    const devices: AppleDevice[] = [];
    for (const name of names) {
        if (name.includes(':') || !SYSFS_DEVICE_NAME.test(name)) continue;
        const entry = join(root, name);
        if (integer(join(entry, 'idVendor'), 16) !== APPLE_VENDOR_ID) continue;
        const product = integer(join(entry, 'idProduct'), 16).toString(16).padStart(4, '0');
        if (
            product !== DFU_PRODUCT_ID.toString(16) &&
            product !== RECOVERY_PRODUCT_ID.toString(16) &&
            !hasInterfaceDriver(entry, name, NORMAL_DRIVER)
        ) {
            continue;
        }
        const bus = integer(join(entry, 'busnum'), 10);
        const address = integer(join(entry, 'devnum'), 10);
        if (!(bus >= 1 && bus <= 255 && address >= 1 && address <= 255)) continue;
        devices.push({
            sysfsName: name,
            bus,
            address,
            vendor: APPLE_VENDOR_ID,
            product,
            serial: text(join(entry, 'serial')),
        });
    }
    return devices.sort((a, b) => (a.sysfsName < b.sysfsName ? -1 : a.sysfsName > b.sysfsName ? 1 : 0));
}

/**
 * Model and iOS version of a connected device, without pairing.
 *
 * `ideviceinfo -s` reads the values SecureROM's lockdown hands out before a
 * trust decision; it never raises the dialog on the phone. Without
 * libimobiledevice-utils the fields stay empty, like apple.py.
 */
export function lockdownDetails(udid: string): LockdownDetails {
    if (programPath('ideviceinfo') === undefined || udid === '') return {};
    const result = runProgram(['ideviceinfo', '-u', udid, '-s'], { timeoutMs: 5000 });
    if (result.status !== 0) return {};
    const details: Record<string, string> = {};
    for (const line of result.stdout.split('\n')) {
        const at = line.indexOf(':');
        if (at < 0) continue;
        const name = line.slice(0, at);
        if ((LOCKDOWN_FIELDS as readonly string[]).includes(name)) details[name] = line.slice(at + 1).trim();
    }
    return details;
}

/** The answer of `apple_status`: every Apple device, in port order. */
export function appleStatus(devices: readonly AppleDevice[] = discover()): {
    devices: AppleDeviceRecord[];
} {
    return statusRecord(devices, { lockdown: lockdownDetails, lease: leaseHolder });
}

/** One openiBoot console as sysfs reports it. */
export interface OibSysfsDevice {
    readonly sysfsName: string;
    readonly bus: number;
    readonly address: number;
    readonly vendor: number;
    readonly product: number;
}

/** Lists openiBoot consoles (0525:1280) without opening them. */
export function discoverOib(root: string = SYSFS_USB): OibSysfsDevice[] {
    let names: string[];
    try {
        names = readdirSync(root).sort();
    } catch (error) {
        throw new AppleDeviceError(
            fmt(_('cannot read the USB device inventory at {path}: {error}'), {
                path: root,
                error: (error as { message?: string }).message ?? String(error),
            }),
        );
    }
    const devices: OibSysfsDevice[] = [];
    for (const name of names) {
        if (name.includes(':')) continue;
        const entry = join(root, name);
        const vendor = integer(join(entry, 'idVendor'), 16);
        const product = integer(join(entry, 'idProduct'), 16);
        if (vendor !== OPENIBOOT_VENDOR_ID || product !== OPENIBOOT_PRODUCT_ID) continue;
        devices.push({
            sysfsName: name,
            bus: integer(join(entry, 'busnum'), 10),
            address: integer(join(entry, 'devnum'), 10),
            vendor,
            product,
        });
    }
    return devices;
}
