// Files that only their owner may read: sessions, pending logins, keys.
//
// WHY THE MODE IS CHECKED ON READ. A file that others can read is refused,
// not silently re-chmodded: someone may have copied it, and the answer has
// to say so. Every write goes to a 0600 staging file that is renamed into
// place, so a crash never leaves a half-written file.

import {
    chmodSync,
    closeSync,
    existsSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    statSync,
    unlinkSync,
    writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import GLib from 'gi://GLib';

import { _, BenchError, fmt } from '@phone-bench/core';

function xdgDirectory(variable: string, fallback: string): string {
    return join(GLib.getenv(variable) || join(homedir(), fallback), 'phone-bench');
}

/** `~/.config/phone-bench`. */
export const configDir = (): string => xdgDirectory('XDG_CONFIG_HOME', '.config');
/** `~/.cache/phone-bench`. */
export const cacheDir = (): string => xdgDirectory('XDG_CACHE_HOME', '.cache');
/** `~/.local/share/phone-bench`. */
export const dataDir = (): string => xdgDirectory('XDG_DATA_HOME', '.local/share');

/** Writes a private file: 0600, in a directory created as 0700, atomically. */
export function writePrivate(path: string, data: Uint8Array | string): string {
    const directory = dirname(path);
    if (!existsSync(directory)) mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temp = `${path}.tmp`;
    const fd = openSync(temp, 'w', 0o600);
    try {
        writeSync(fd, typeof data === 'string' ? new TextEncoder().encode(data) : data);
    } finally {
        closeSync(fd);
    }
    chmodSync(temp, 0o600);
    renameSync(temp, path);
    return path;
}

/** Reads a private file, `undefined` when it is missing; one that others can read is an error. */
export function readPrivate(path: string): string | undefined {
    try {
        if ((statSync(path).mode & 0o077) !== 0) {
            throw new BenchError(fmt(_('{path} is readable by others; chmod 600 it or delete it'), { path }));
        }
        return readFileSync(path, 'utf-8');
    } catch (error) {
        if ((error as { code?: string }).code === 'ENOENT') return undefined;
        throw error;
    }
}

/** Deletes a file, ignoring a missing one. */
export function removeFile(path: string): void {
    try {
        unlinkSync(path);
    } catch (error) {
        if ((error as { code?: string }).code !== 'ENOENT') throw error;
    }
}
