// The USB bus as sysfs shows it, next to the WebUSB devices.
//
// WHY BOTH. WebUSB hides where a device is plugged in, on purpose. The bench
// needs it: two consoles in RCM have the same ids and no serial, so only the
// port tells them apart, and the lease is named after it.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { _, BenchError, fmt } from '@phone-bench/core';
import { createUsb } from '@gjsify/webusb';
import type { USBDevice } from '@gjsify/webusb';

/** The kernel's USB device directory. */
export const SYSFS_USB = '/sys/bus/usb/devices';

/** One device on the bus. */
export interface BusDevice {
    /** The sysfs name, e.g. `1-2.3`: the port path from the root hub. */
    readonly name: string;
    /** The sysfs directory. */
    readonly path: string;
    readonly vendorId: number;
    readonly productId: number;
    /** The bus number, and the device number that changes with every plug. */
    readonly bus: number;
    readonly address: number;
    readonly serial: string;
    /** The labels the device gives itself; empty when it has none. */
    readonly manufacturer: string;
    readonly product: string;
}

const DEVICE_NAME = /^[0-9]+(?:-[0-9]+)?(?:\.[0-9]+)*$/;

/** Every device on the bus, sorted by name. A device that vanishes while it is read is left out. */
export function listUsb(root: string = SYSFS_USB): BusDevice[] {
    let names: string[];
    try {
        names = readdirSync(root);
    } catch (error) {
        throw new BenchError(
            fmt(_('cannot read the USB device inventory at {path}: {error}'), {
                path: root,
                error: String(error),
            }),
        );
    }
    const devices: BusDevice[] = [];
    for (const name of names.filter((entry) => DEVICE_NAME.test(entry)).sort()) {
        const path = join(root, name);
        const text = (attribute: string): string => readFileSync(join(path, attribute), 'utf8').trim();
        const label = (attribute: string): string =>
            existsSync(join(path, attribute)) ? text(attribute) : '';
        try {
            devices.push({
                name,
                path,
                vendorId: Number.parseInt(text('idVendor'), 16),
                productId: Number.parseInt(text('idProduct'), 16),
                bus: Number.parseInt(text('busnum'), 10),
                address: Number.parseInt(text('devnum'), 10),
                serial: label('serial'),
                manufacturer: label('manufacturer'),
                product: label('product'),
            });
        } catch {
            continue;
        }
    }
    return devices;
}

/**
 * The WebUSB device behind one bus device.
 *
 * WebUSB names no port, so this refuses when more than one device with the
 * same ids and serial is attached: writing to the wrong one is worse than
 * asking the person to unplug it.
 */
export async function findUsbDevice(wanted: BusDevice): Promise<USBDevice> {
    const usb = await createUsb();
    const same = (await usb.getDevices()).filter(
        (device) =>
            device.vendorId === wanted.vendorId &&
            device.productId === wanted.productId &&
            (device.serialNumber ?? '') === wanted.serial,
    );
    const now = listUsb().find((device) => device.name === wanted.name);
    if (same.length === 0 || now === undefined || now.address !== wanted.address) {
        throw new BenchError(_('the selected USB device disappeared or changed; replug and retry'));
    }
    if (same.length > 1) {
        throw new BenchError(_('several identical USB devices are attached; unplug all but one'));
    }
    return same[0] as USBDevice;
}
