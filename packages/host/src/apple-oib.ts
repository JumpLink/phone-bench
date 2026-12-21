// The openiBoot console session: find the console, upload files, run
// commands, optionally jump, and report what it said.
//
// This is apple.py's `oib()`. The console protocol itself is
// @phone-bench/core's `OibConsole`; this module is the device selection and
// the record around it.

import { readFileSync } from 'node:fs';

import { createUsb } from '@gjsify/webusb';

import { AppleDfuError, OibConsole, _, fmt } from '@phone-bench/core';
import type { OibDevice } from '@phone-bench/core';
import type { UsbNamespace } from './usb.js';

import { discoverOib } from './apple-devices.js';

/** One file to upload: where it is and where it goes. */
export interface OibSessionFile {
    readonly path: string;
    readonly address: string | number;
}

/** What a console session can be told. */
export interface OibSessionOptions {
    readonly port?: string;
    readonly commands?: readonly string[];
    readonly files?: readonly OibSessionFile[];
    readonly jump?: string | number;
}

/** The hooks a session takes; the defaults are the machine's. */
export interface OibSessionHooks {
    readonly usb?: UsbNamespace;
    readonly discoverOibDevices?: typeof discoverOib;
    readonly readFile?: (path: string) => Uint8Array;
    readonly onStep?: (step: { step: string; result: string }) => void;
}

/** What a console session did. */
export interface OibSessionRecord {
    readonly usb: string;
    readonly usb_id: string;
    readonly sent: readonly Record<string, unknown>[];
    readonly output: string;
}

/** Parses an address that may be decimal or `0x` hex. */
export function parseAddress(value: string | number): number {
    const address = typeof value === 'number' ? value : Number.parseInt(value, 0);
    if (!Number.isInteger(address) || address < 0) {
        throw new AppleDfuError(fmt(_('not an address: {address}'), { address: String(value) }));
    }
    return address;
}

/**
 * Drives a running openiBoot console.
 *
 * The console only exists while openiBoot runs; after `jump` the USB device
 * is gone and the phone runs whatever was loaded.
 */
export async function oibSession(
    options: OibSessionOptions = {},
    hooks: OibSessionHooks = {},
): Promise<OibSessionRecord> {
    const usb = hooks.usb ?? ((await createUsb()) as unknown as UsbNamespace | undefined);
    if (usb === undefined || usb === null) throw new AppleDfuError('no WebUSB backend');
    const discover = hooks.discoverOibDevices ?? discoverOib;
    const readFile = hooks.readFile ?? ((path: string) => new Uint8Array(readFileSync(path)));

    const consoleDevice = (await usb.getDevices()).find(
        (candidate) => candidate.vendorId === 0x0525 && candidate.productId === 0x1280,
    );
    const sysfs = discover().filter(
        (device) => options.port === undefined || device.sysfsName === options.port,
    );
    if (consoleDevice === undefined || sysfs.length !== 1) {
        throw new AppleDfuError(
            fmt(_('expected exactly one openiBoot console (0525:1280), found {count}; use --port'), {
                count: consoleDevice === undefined ? 0 : sysfs.length,
            }),
        );
    }

    const console_ = new OibConsole(consoleDevice as unknown as OibDevice, { onStep: hooks.onStep });
    const sent: Record<string, unknown>[] = [];
    let output = '';
    await console_.open();
    try {
        output += await console_.drain();
        for (const file of options.files ?? []) {
            const data = readFile(file.path);
            const address = parseAddress(file.address);
            await console_.sendFile(data as Uint8Array<ArrayBuffer>, address);
            sent.push({ path: file.path, address, bytes: data.length });
            output += await console_.drain();
        }
        for (const text of options.commands ?? []) await console_.command(text);
        if (options.jump !== undefined) {
            const target = parseAddress(options.jump);
            await console_.jump(target);
            sent.push({ jumped: target });
        }
        output += await console_.drain();
    } finally {
        await console_.close();
    }
    return { usb: (sysfs[0] as { sysfsName: string }).sysfsName, usb_id: '0525:1280', sent, output };
}
