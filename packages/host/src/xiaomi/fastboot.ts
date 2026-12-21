// The bootloader of the Xiaomi phone, over fastboot.
//
// This module is the one place that talks to the phone; the flow code takes
// the fastboot link as a parameter.

import { mkdtempSync, openSync, closeSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { XiaomiError } from '@phone-bench/core';

import { fastbootSerials, getvar, lines, realFastboot, value } from '../fastboot.js';
import type { Fastboot } from '../fastboot.js';

/** The product of the phone this profile was built for: the Mi 10T Pro. */
export const DEFAULT_PRODUCT = 'apollo';

/** The lease id of the phone, for the device lease between concurrent runs. */
export const LEASE_ID = 'mi10tpro';

/** The error a precondition on the phone or the fastboot link raises. */
export class XiaomiDeviceError extends XiaomiError {
    constructor(message: string) {
        super(message);
        this.name = 'XiaomiDeviceError';
    }
}

/**
 * The serial and product of the one fastboot device that answers `product`.
 *
 * Other fastboot devices on the host get one `getvar product` and nothing
 * else: an iPhone or a second Android phone may be on the bench too.
 */
export function findDevice(
    fastboot: Fastboot,
    serial?: string,
    product: string = DEFAULT_PRODUCT,
): { readonly serial: string; readonly product: string } {
    const candidates = serial !== undefined ? [serial] : fastbootSerials(fastboot);
    if (candidates.length === 0) {
        throw new XiaomiDeviceError('no fastboot device; boot the phone with Power + Volume down');
    }
    const matches: string[] = [];
    for (const candidate of candidates) {
        const answer = getvar(fastboot, candidate, 'product');
        if (answer === product) {
            matches.push(candidate);
        } else if (serial !== undefined) {
            throw new XiaomiDeviceError(`${serial} answers product ${answer}, not ${product}`);
        }
    }
    if (matches.length !== 1) {
        throw new XiaomiDeviceError(
            `expected one fastboot device with product ${product}, found ${matches.length}`,
        );
    }
    return { serial: matches[0] as string, product };
}

/** What a fastboot variable means: yes/true/1, no/false/0, or unknown. */
export function truthy(answer: string | undefined): boolean | undefined {
    if (answer === undefined) return undefined;
    return ['yes', 'true', '1'].includes(answer.trim().toLowerCase());
}

/** What `status` reports. */
export interface XiaomiStatus {
    readonly serial: string;
    readonly product: string;
    readonly unlocked: boolean | undefined;
    readonly secure: boolean | undefined;
    readonly deviceInfo: readonly string[];
}

/** Read-only: product, unlocked, secure and `oem device-info`. */
export function status(fastboot: Fastboot = realFastboot, serial?: string, product?: string): XiaomiStatus {
    const found = findDevice(fastboot, serial, product);
    const info = lines(fastboot(['-s', found.serial, 'oem', 'device-info'], 15_000)).filter(
        (line) =>
            !line.startsWith('OKAY') &&
            !line.startsWith('Finished') &&
            !line.startsWith('FAILED') &&
            !line.startsWith('Unknown') &&
            !line.startsWith('unknown') &&
            !line.startsWith('< waiting'),
    );
    return {
        serial: found.serial,
        product: found.product,
        unlocked: truthy(getvar(fastboot, found.serial, 'unlocked')),
        secure: truthy(getvar(fastboot, found.serial, 'secure')),
        deviceInfo: info,
    };
}

/** `getvar token`, or `oem get_token` where that is how the bootloader hands it out. */
export function readDeviceToken(fastboot: Fastboot, serial: string): string {
    let token = getvar(fastboot, serial, 'token');
    if (token === undefined || token === '') {
        token = value(lines(fastboot(['-s', serial, 'oem', 'get_token'], 15_000)), 'token');
    }
    if (token === undefined || token === '') {
        throw new XiaomiDeviceError('the bootloader gave no device token');
    }
    return token;
}

/**
 * The only writes to the phone: stage the server's token file, then
 * `oem unlock`.
 *
 * The token file lives in a private temporary directory and is removed in
 * every case, also when the unlock fails: it is the account's signed
 * unlock token and must not stay on disk.
 */
export function stageAndUnlock(fastboot: Fastboot, serial: string, blob: Uint8Array): void {
    const directory = mkdtempSync(join(tmpdir(), 'xiaomi-token-'));
    const path = join(directory, 'encryptData');
    try {
        const fd = openSync(path, 'wx', 0o600);
        try {
            writeSync(fd, blob);
        } finally {
            closeSync(fd);
        }
        for (const step of [
            ['stage', path],
            ['oem', 'unlock'],
        ] as const) {
            const result = fastboot(['-s', serial, ...step], 60_000);
            if (result.status !== 0) {
                throw new XiaomiDeviceError(
                    `fastboot ${step[0]} failed: ${lines(result).join(' | ').slice(-300)}`,
                );
            }
        }
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

/** The status as the CLI and the MCP tool report it. */
export function statusRecord(status: XiaomiStatus) {
    return {
        serial: status.serial,
        product: status.product,
        unlocked: status.unlocked ?? null,
        secure: status.secure ?? null,
        device_info: status.deviceInfo,
    };
}
