// The key of Sphaira's bench channel.
//
// It is 32 random bytes kept as 64 hex characters in
// `~/.config/phone-bench/switch-bench.key` (mode 0600, refused if group or
// other can read it). The console's copy is `/config/sphaira/bench.key` on the
// SD card; nothing here writes to the card. No message ever quotes the file.

import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { BenchChannelError, _, fmt, hex, parseBenchKey } from '@phone-bench/core';

import { configDir, readPrivate, writePrivate } from '../private-files.js';

export const benchKeyPath = (): string => join(configDir(), 'switch-bench.key');

function randomBytes(count: number): Uint8Array {
    const data = new Uint8Array(count);
    const fd = openSync('/dev/urandom', 'r');
    try {
        if (readSync(fd, data, 0, count, null) !== count) {
            throw new BenchChannelError(_('cannot read random bytes'));
        }
    } finally {
        closeSync(fd);
    }
    return data;
}

/** Creates the host's key if it is missing; `force` replaces one that is there. */
export function createBenchKey(
    force = false,
    path: string = benchKeyPath(),
): { path: string; created: boolean } {
    if (existsSync(path) && !force) return { path, created: false };
    writePrivate(path, `${hex(randomBytes(32))}\n`);
    return { path, created: true };
}

export function loadBenchKey(path: string = benchKeyPath()): Uint8Array {
    if (!existsSync(path)) {
        throw new BenchChannelError(
            fmt(_('no bench key at {path}: run `phone-bench switch-bench-key` and copy it to the console'), {
                path,
            }),
        );
    }
    if (!statSync(path).isFile()) {
        throw new BenchChannelError(fmt(_('the bench key {path} is not a regular file'), { path }));
    }
    const key = parseBenchKey(readPrivate(path) ?? '');
    if (key === undefined) {
        throw new BenchChannelError(
            fmt(_('the bench key {path} must hold exactly 64 hex characters'), { path }),
        );
    }
    return key;
}
