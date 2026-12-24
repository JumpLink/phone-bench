// The USB bus as sysfs shows it, next to the WebUSB devices.
//
// WHY BOTH. WebUSB hides where a device is plugged in, on purpose. The bench
// needs it: two consoles in RCM have the same ids and no serial, so only the
// port tells them apart, and the lease is named after it.

import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { basename, join } from 'node:path';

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

/** One interface of a device: `ff/42/01` is adb. */
export interface UsbInterface {
    /** Class, subclass and protocol in hex, e.g. `ff/42/03`. */
    readonly type: string;
    /** The label, e.g. `MTP`; empty when it has none. */
    readonly label: string;
}

/** The interfaces of a device in its active configuration. */
export function listInterfaces(device: BusDevice, root: string = SYSFS_USB): UsbInterface[] {
    const read = (path: string): string => {
        try {
            return readFileSync(path, 'utf8').trim();
        } catch {
            return '';
        }
    };
    return readdirSync(root)
        .filter((name) => name.startsWith(`${device.name}:`))
        .sort()
        .map((name) => ({
            type: ['bInterfaceClass', 'bInterfaceSubClass', 'bInterfaceProtocol']
                .map((attribute) => read(join(root, name, attribute)).toLowerCase())
                .join('/'),
            label: read(join(root, name, 'interface')),
        }));
}

/**
 * The other name of the same socket. A USB 3 port is on two buses: a phone that
 * runs Android on the fast one shows its bootloader on the slow one. Ask while
 * the device is attached.
 */
export function peerPort(port: string, root: string = SYSFS_USB): string | undefined {
    let target: string;
    try {
        target = basename(readlinkSync(join(root, port, 'port', 'peer')));
    } catch {
        return undefined;
    }
    // `usb1-port3` is a port of a root hub, `1-2-port3` one of the hub at 1-2.
    const parts = /^(?:usb(\d+)|(\d+-[\d.]+))-port(\d+)$/.exec(target);
    if (parts === null) return undefined;
    return parts[1] === undefined ? `${parts[2]}.${parts[3]}` : `${parts[1]}-${parts[3]}`;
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
