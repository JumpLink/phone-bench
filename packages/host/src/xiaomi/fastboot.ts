// The fastboot commands of the Xiaomi device.
//
// WHY FASTBOOT AND NOT WEBUSB. The bootloader unlocks over the fastboot
// protocol, and fastboot is what the phone's bootloader speaks on this
// machine already. The Python prototype shells out to it, and the WebUSB
// backend of this bench does not implement the fastboot protocol yet
// (that is its own M4 slice). So this module is the one place that talks
// to the phone, and the flow code takes it as a parameter, so a test can
// put a fake phone there.
//
// FASTBOOT TALKS ON STDERR. `getvar product` answers `product: apollo` on
// stderr, and `oem` commands prefix each line with `(bootloader)`. Both
// are stripped here, so callers read plain lines.

import { mkdtempSync, openSync, closeSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { XiaomiError } from '@phone-bench/core';

import { programPath, runProgram } from '../program.js';
import type { ProgramResult } from '../program.js';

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

/** How a fastboot command is run; a test passes a fake phone. */
export type Fastboot = (args: readonly string[], timeoutMs?: number) => ProgramResult;

/** Runs the real fastboot. */
export const realFastboot: Fastboot = (args, timeoutMs = 30_000) => {
    if (programPath('fastboot') === undefined) {
        throw new XiaomiDeviceError('fastboot is not installed');
    }
    return runProgram(['fastboot', ...args], { timeoutMs });
};

/** The non-empty lines of a fastboot answer, `(bootloader)` stripped. */
export function lines(result: ProgramResult): string[] {
    const out: string[] = [];
    for (const raw of `${result.stderr}\n${result.stdout}`.split('\n')) {
        let line = raw.trim();
        if (line.startsWith('(bootloader)')) line = line.slice('(bootloader)'.length).trim();
        if (line !== '') out.push(line);
    }
    return out;
}

/** The value of a `name: value` line, joined when the line repeats. */
export function value(allLines: readonly string[], name: string): string | undefined {
    const found = allLines
        .filter((line) => line.startsWith(`${name}:`))
        // Only the first colon separates: a token is `0x1AB:cd`.
        .map((line) => line.slice(name.length + 1).trim());
    return found.length > 0 ? found.join('') : undefined;
}

/** One `getvar` of a device. */
export function getvar(fastboot: Fastboot, serial: string, name: string): string | undefined {
    return value(lines(fastboot(['-s', serial, 'getvar', name], 15_000)), name);
}

/** The serials of the fastboot devices attached. */
export function fastbootSerials(fastboot: Fastboot): string[] {
    const out: string[] = [];
    for (const line of fastboot(['devices'], 10_000).stdout.split('\n')) {
        const fields = line.trim().split(/\s+/);
        if (fields.length >= 2 && fields[1] === 'fastboot' && fields[0] !== undefined) out.push(fields[0]);
    }
    return out;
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
