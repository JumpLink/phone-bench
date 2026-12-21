// The sysfs inventory: the port of test_apple.py's DiscoverTests and
// OibTests' discovery. The test builds a fake sysfs tree in a temporary
// directory, so it never reads the machine's real USB tree.

import { describe, expect, it } from '@gjsify/unit';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AppleDeviceError } from '@phone-bench/core';

import { discover, discoverOib } from './apple-devices.js';

/** Writes one fake USB device entry. */
function usb(
    root: string,
    name: string,
    vendor: string,
    product: string,
    serial = '',
    driver?: string,
    number = 9,
): void {
    const device = join(root, name);
    mkdirSync(device);
    writeFileSync(join(device, 'idVendor'), `${vendor}\n`);
    writeFileSync(join(device, 'idProduct'), `${product}\n`);
    writeFileSync(join(device, 'serial'), `${serial}\n`);
    writeFileSync(join(device, 'busnum'), '1\n');
    writeFileSync(join(device, 'devnum'), `${number}\n`);
    writeFileSync(join(device, 'dev'), `189:${number}\n`);
    if (driver !== undefined) {
        const target = join(root, 'drivers', driver);
        mkdirSync(target, { recursive: true });
        mkdirSync(join(device, `${name}:1.0`));
        symlinkSync(target, join(device, `${name}:1.0`, 'driver'));
    }
}

/** A temporary sysfs root. */
function withRoot(work: (root: string) => void): void {
    const root = mkdtempSync(join(tmpdir(), 'phone-bench-usb-'));
    try {
        work(root);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

export default async () => {
    await describe('the USB inventory', async () => {
        await it('lists DFU, recovery and iOS devices in port order', () => {
            withRoot((root) => {
                usb(root, '1-9', '05ac', '1297', '0'.repeat(40), 'ipheth', 66);
                usb(root, '1-3', '05ac', '1227', 'CPID:8930', undefined, 67);
                usb(root, '1-5', '05ac', '1281', '', undefined, 68);
                mkdirSync(join(root, 'usb1'));
                mkdirSync(join(root, '1-3:1.0'));
                const devices = discover(root);
                expect(
                    devices.map((device) => [device.sysfsName, device.product, device.address]),
                ).toStrictEqual([
                    ['1-3', '1227', 67],
                    ['1-5', '1281', 68],
                    ['1-9', '1297', 66],
                ]);
            });
        });

        await it('ignores Apple keyboards and other vendors', () => {
            withRoot((root) => {
                usb(root, '1-2', '05ac', '0266', 'keyboard', undefined, 2);
                usb(root, '1-4', '0955', '7321', '', undefined, 4);
                expect(discover(root)).toStrictEqual([]);
            });
        });

        await it('refuses a root it cannot read', () => {
            let raised: unknown;
            try {
                discover('/nonexistent-sysfs-root');
            } catch (error) {
                raised = error;
            }
            expect(raised instanceof AppleDeviceError).toEqual(true);
            expect(String(raised)).toContain('cannot read the USB device inventory');
        });

        await it('finds the openiBoot console by its ids', () => {
            withRoot((root) => {
                usb(root, '1-9', '0525', '1280', '', undefined, 95);
                usb(root, '1-3', '05ac', '1227', 'CPID:8930', undefined, 96);
                const devices = discoverOib(root);
                expect(
                    devices.map((device) => [
                        device.sysfsName,
                        device.bus,
                        device.address,
                        device.vendor,
                        device.product,
                    ]),
                ).toStrictEqual([['1-9', 1, 95, 0x0525, 0x1280]]);
            });
        });
    });
};
