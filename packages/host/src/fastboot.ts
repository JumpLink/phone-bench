// The fastboot link, for every phone that speaks it.
//
// WHY FASTBOOT AND NOT WEBUSB. The WebUSB backend of this bench does not
// implement the fastboot protocol yet, and the program is on the machine
// already. The flows take it as a parameter, so a test can put a fake phone
// there.
//
// FASTBOOT TALKS ON STDERR. `getvar product` answers `product: apollo` on
// stderr, and `oem` commands prefix each line with `(bootloader)`. Both
// are stripped here, so callers read plain lines.

import { BenchError, _ } from '@phone-bench/core';

import { programPath, runProgram } from './program.js';
import type { ProgramResult } from './program.js';

/** How a fastboot command is run; a test passes a fake phone. */
export type Fastboot = (args: readonly string[], timeoutMs?: number) => ProgramResult;

/** Runs the real fastboot. */
export const realFastboot: Fastboot = (args, timeoutMs = 30_000) => {
    if (programPath('fastboot') === undefined) {
        throw new BenchError(_('fastboot is not installed'));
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
