// A snapshot directory on the host.
//
// THE FORMAT IS THE PYTHON PROTOTYPE'S, so its snapshots stay readable and
// ours are readable to it: two tars, JSON with one space of indent, and a
// `sha256sum` manifest over every file. All of it is private data: the
// directory is 0700, each file 0600 from its first byte.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { BackupError, _, fmt, parseCounts } from '@phone-bench/core';
import type { DebPackage, PackageSource } from '@phone-bench/core';

import { writePrivate } from '../private-files.js';
import { runProgram } from '../program.js';

const MANIFEST = 'MANIFEST.sha256';
const RESTORED_COUNTS = 'counts-restored.txt';
/** Every file a snapshot has, besides the manifest. */
export const SNAPSHOT_FILES = [
    'home.tar',
    'system.tar',
    'packages.json',
    'flatpaks.json',
    'units.txt',
    'counts.txt',
    'snapshot.json',
] as const;

export interface OutsidePackage extends DebPackage {
    readonly source?: PackageSource | null;
}

export interface FlatpakApp {
    readonly installation: string;
    readonly origin: string;
    readonly application: string;
    readonly branch: string;
}

/** What a snapshot says, without its archives. */
export interface Snapshot {
    readonly excludes: readonly string[];
    readonly apt: readonly DebPackage[];
    readonly outside: readonly OutsidePackage[];
    readonly flatpaks: readonly FlatpakApp[];
    readonly units: readonly string[];
    readonly counts: Readonly<Record<string, number>>;
}

function isFile(path: string): boolean {
    try {
        return statSync(path).isFile();
    } catch {
        return false;
    }
}

/** Writes JSON as Python's `json.dumps(…, indent=1)` does: one space of indent, ASCII only. */
export function writeJson(path: string, value: unknown): void {
    const text = JSON.stringify(value, null, 1).replace(
        /[\u0080-￿]/g,
        (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
    writePrivate(path, `${text}\n`);
}

/** The SHA-256 of a file. `sha256sum` streams it: a home directory does not fit into memory. */
function hashFile(path: string): string {
    const result = runProgram(['sha256sum'], { stdinPath: path, timeoutMs: 0 });
    const digest = /^[0-9a-f]{64}/.exec(result.stdout)?.[0];
    if (!result.ok || digest === undefined) {
        throw new BackupError(fmt(_('cannot hash {path}: {error}'), { path, error: result.stderr.trim() }));
    }
    return digest;
}

function filesBelow(directory: string, prefix = ''): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const name = `${prefix}${entry.name}`;
        const path = join(directory, entry.name);
        if (entry.isDirectory()) return filesBelow(path, `${name}/`);
        return isFile(path) && entry.name !== MANIFEST && entry.name !== RESTORED_COUNTS ? [name] : [];
    });
}

/** Writes the manifest over every file and returns how many there are. */
export function writeManifest(snapshot: string): number {
    const names = filesBelow(snapshot).sort();
    const lines = names.map((name) => `${hashFile(join(snapshot, name))}  ${name}\n`);
    writePrivate(join(snapshot, MANIFEST), lines.join(''));
    return names.length;
}

/** The names that are missing or whose SHA-256 differs; empty means what the manifest lists is intact. */
export function verifyManifest(snapshot: string): string[] {
    const bad: string[] = [];
    for (const { digest, name } of readManifest(snapshot)) {
        const path = join(snapshot, name);
        const inside = name !== '' && !name.startsWith('/') && !name.split('/').includes('..');
        if (!inside || !isFile(path) || hashFile(path) !== digest) bad.push(name);
    }
    return bad;
}

/** The files of a snapshot its manifest does not list. A manifest that was cut short lists nothing wrong. */
export function unlistedFiles(snapshot: string): string[] {
    const listed = new Set(readManifest(snapshot).map((entry) => entry.name));
    return SNAPSHOT_FILES.filter((name) => !listed.has(name));
}

function readManifest(snapshot: string): { digest: string; name: string }[] {
    const path = join(snapshot, MANIFEST);
    if (!isFile(path)) throw new BackupError(fmt(_('{path} missing'), { path }));
    return readFileSync(path, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => {
            const gap = line.indexOf('  ');
            return gap < 0
                ? { digest: line, name: '' }
                : { digest: line.slice(0, gap), name: line.slice(gap + 2) };
        });
}

/** Reads what a snapshot says; a missing or broken file is an error. */
export function loadSnapshot(snapshot: string): Snapshot {
    for (const name of [...SNAPSHOT_FILES, MANIFEST]) {
        const path = join(snapshot, name);
        if (!isFile(path)) throw new BackupError(fmt(_('{path} missing'), { path }));
    }
    const text = (name: string): string => readFileSync(join(snapshot, name), 'utf8');
    const json = (name: string): unknown => {
        try {
            return JSON.parse(text(name));
        } catch (error) {
            throw new BackupError(
                fmt(_('{path} is not JSON: {error}'), { path: join(snapshot, name), error: String(error) }),
            );
        }
    };
    const packages = json('packages.json') as Pick<Snapshot, 'apt' | 'outside'>;
    return {
        excludes: (json('snapshot.json') as { excludes?: string[] }).excludes ?? [],
        apt: packages.apt,
        outside: packages.outside,
        flatpaks: json('flatpaks.json') as FlatpakApp[],
        units: text('units.txt').split(/\s+/).filter(Boolean),
        counts: parseCounts(text('counts.txt')),
    };
}

/** Keeps the counts of the restored phone next to the snapshot's. */
export function writeRestoredCounts(snapshot: string, text: string): void {
    writePrivate(join(snapshot, RESTORED_COUNTS), text);
}
