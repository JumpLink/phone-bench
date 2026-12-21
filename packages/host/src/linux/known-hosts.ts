// The host keys phone-bench trusts, in known_hosts files of its own.
//
// Each phone has its own file, named by its lease name, and its keys are
// filed under the alias of that name, not its address: a phone that moves to
// another address keeps its key, and a key stored for one phone never vouches
// for another. Only work that holds the phone's lease touches its file, so
// two writers never meet; ssh's own append included.

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { forgetHost, hostKeyFingerprints, knownHostsLines } from '@phone-bench/core';
import type { HostKey } from '@phone-bench/core';

import { configDir, writePrivate } from '../private-files.js';

/** `~/.config/phone-bench/known_hosts.d`. */
export const defaultKnownHostsDirectory = (): string => join(configDir(), 'known_hosts.d');

const read = (path: string): string => (existsSync(path) ? readFileSync(path, 'utf8') : '');

/** Creates the folder ssh writes the file into; ssh creates the file itself, not its folder. */
export function prepareKnownHosts(path: string): void {
    const directory = dirname(path);
    if (!existsSync(directory)) mkdirSync(directory, { recursive: true, mode: 0o700 });
}

/** Forgets the keys of one phone, so the next connection stores the key it shows. */
export function forgetHostKey(path: string, alias: string): void {
    const text = read(path);
    const kept = forgetHost(text, alias);
    if (kept !== text) writePrivate(path, kept);
}

/** The keys stored for one phone. */
export const storedKeys = (path: string, alias: string): HostKey[] => hostKeyFingerprints(read(path), alias);

/** Makes `keys` the only ones stored for one phone. */
export function pinHostKeys(path: string, alias: string, keys: readonly HostKey[]): void {
    const kept = forgetHost(read(path), alias);
    writePrivate(path, `${kept}${keys.map((key) => `${key.line}\n`).join('')}`);
}

/** Adds public keys for one phone; returns how many were new. */
export function trustHostKeys(path: string, alias: string, publicKeys: string): number {
    const text = read(path);
    const have = new Set(text.split('\n'));
    const added = knownHostsLines(alias, publicKeys).filter((line) => !have.has(line));
    if (added.length === 0) return 0;
    const base = text === '' || text.endsWith('\n') ? text : `${text}\n`;
    writePrivate(path, `${base}${added.map((line) => `${line}\n`).join('')}`);
    return added.length;
}
