// The device lease: one run at a time per phone.
//
// WHY. Two runs on the same phone would both ask the unlock server, and a
// nonce works once: the second run would fail confusingly, and when the
// waiting period is over each check can spend the month's token.
//
// HOW. An exclusive lock file: `open(…, 'wx')` is atomic, so the first
// run wins and the second reads who holds it. The file names the purpose
// and the process, and it is removed when the run ends.
//
// NOT YET THE PYTHON LEASE. The prototype shares an flock file with
// `scripts/phone-lease`; GJS exposes no flock. Until the Python part is
// gone, the two do not see each other's lock. The file is the same path, so
// the metadata is at least readable from both.

import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

import GLib from 'gi://GLib';

import { XiaomiError } from '@phone-bench/core';

/** How long a lock without an owner is trusted, in seconds. */
const STALE_AFTER = 2 * 60 * 60;

/** The directory of the leases, shared with the Python prototype. */
function leaseDirectory(): string {
    const runtime = GLib.getenv('XDG_RUNTIME_DIR');
    return join(runtime !== null && runtime !== '' ? runtime : '/tmp', 'phone-leases');
}

/** One held lease; `release` removes it. */
export interface Lease {
    release(): void;
}

/**
 * Takes the lease of `deviceId`, or throws when another run holds it.
 *
 * Returned synchronously and released by the caller in a `finally`.
 */
export function deviceLease(deviceId: string, purpose: string): Lease {
    if (!/^[A-Za-z0-9_.-]+$/.test(deviceId)) {
        throw new XiaomiError(`invalid lease id ${deviceId}`);
    }
    const directory = leaseDirectory();
    GLib.mkdir_with_parents(directory, 0o700);
    const path = join(directory, `${deviceId}.lock`);
    let fd: number;
    try {
        fd = openSync(path, 'wx', 0o600);
    } catch (error) {
        if ((error as { code?: string }).code !== 'EEXIST') throw error;
        const holder = readFileSync(path, 'utf-8').trim();
        const age = Date.now() / 1000 - statSync(path).mtimeMs / 1000;
        if (holder === '' && age > STALE_AFTER) {
            unlinkSync(path);
            return deviceLease(deviceId, purpose);
        }
        throw new XiaomiError(`${deviceId} is leased: ${holder || 'unknown session'}`);
    }
    try {
        writeSync(fd, `${purpose} (pid ${process.pid})\n`);
    } finally {
        closeSync(fd);
    }
    return {
        release(): void {
            try {
                unlinkSync(path);
            } catch {
                // Already gone: the lease is not ours to complain about.
            }
        },
    };
}
