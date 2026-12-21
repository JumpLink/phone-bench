// The records of the last crashed boot, copied over the console.
//
// It works in the initramfs shell and after the handover, where they come
// from systemd's archive instead. The records stay local and private: they
// hold the device's boot log.

import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import {
    LIST_PSTORE,
    M7Error,
    _,
    base64Decode,
    fmt,
    panicLine,
    parsePstoreListing,
    sha256Hex,
} from '@phone-bench/core';

import { writePrivate } from '../private-files.js';
import { M7_LEASE_ID, realM7Bench, requireTty } from './bench.js';
import type { M7Bench } from './bench.js';
import { runOnConsole } from './console.js';

/** One copied record. */
export interface PstoreRecord {
    readonly name: string;
    readonly bytes: number;
    readonly sha256: string;
    readonly panic: string | null;
}

/** Writes a record only when its SHA-256 is the one the phone computed. */
export function keepRecord(
    directory: string,
    name: string,
    data: Uint8Array,
    phoneSha256: string,
): PstoreRecord {
    const sha256 = sha256Hex(data);
    if (sha256 !== phoneSha256) {
        throw new M7Error(
            fmt(_("{name}: local SHA-256 {local} differs from the phone's {phone}"), {
                name,
                local: sha256,
                phone: phoneSha256,
            }),
        );
    }
    writePrivate(join(directory, name), data);
    return { name, bytes: data.length, sha256, panic: panicLine(data) };
}

/** Copies the pstore records off the phone into a new or empty host directory. */
export async function m7Pstore(directory: string, bench: M7Bench = realM7Bench): Promise<object> {
    if (!isAbsolute(directory)) throw new M7Error(_('host_dir must be absolute'));
    if (existsSync(directory)) {
        if (!statSync(directory).isDirectory() || readdirSync(directory).length > 0) {
            throw new M7Error(fmt(_('{path} is not an empty directory'), { path: directory }));
        }
    }
    return bench.lease(M7_LEASE_ID, 'phone-bench m7 pstore', async () => {
        const tty = requireTty(bench);
        const read = async (command: string, seconds: number): Promise<string> => {
            const { complete, output } = await runOnConsole(command, seconds, tty, bench);
            if (!complete) throw new M7Error(fmt(_('{command} did not complete'), { command }));
            return output;
        };
        const { source, names } = parsePstoreListing(await read(LIST_PSTORE, 20));
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const files: PstoreRecord[] = [];
        for (const name of names) {
            const remote = `${source}/${name}`;
            const digest = (await read(`sha256sum ${remote}`, 20)).trim().split(/\s+/)[0] as string;
            const data = base64Decode(await read(`base64 ${remote}`, 120));
            files.push(keepRecord(directory, name, data, digest));
        }
        return { dir: directory, source, files };
    });
}
