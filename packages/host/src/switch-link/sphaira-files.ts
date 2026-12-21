// The files on this machine that Sphaira's USB install reads and its export writes.
//
// Only files the caller names are offered, and an exported file stays inside
// the folder the caller names.

import {
    closeSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readSync,
    readdirSync,
    realpathSync,
    renameSync,
    statSync,
    writeSync,
} from 'node:fs';
import { basename, extname, isAbsolute, join, sep } from 'node:path';

import { INSTALLABLE, SphairaError, _, exportSegments, fmt } from '@phone-bench/core';
import type { ExportSink, OfferedFile, TitleLibrary } from '@phone-bench/core';

const isInstallable = (name: string): boolean => INSTALLABLE.includes(extname(name).toLowerCase());

function kindOf(path: string, stat: typeof statSync = statSync): 'file' | 'folder' | 'other' | undefined {
    try {
        const info = stat(path);
        return info.isDirectory() ? 'folder' : info.isFile() ? 'file' : 'other';
    } catch {
        return undefined;
    }
}

export const isFolder = (path: string): boolean => kindOf(path) === 'folder';

/** Every file below a folder, in name order. Does not follow a link to a folder, so it cannot loop. */
function* filesBelow(folder: string): Generator<string> {
    let names: string[];
    try {
        names = readdirSync(folder);
    } catch {
        return;
    }
    for (const name of names.sort()) {
        const path = join(folder, name);
        if (kindOf(path, lstatSync as typeof statSync) === 'folder') yield* filesBelow(path);
        else if (kindOf(path) === 'file') yield path;
    }
}

/** The files to offer: named files, and everything installable below named folders. */
export function installables(paths: readonly string[]): string[] {
    const files = paths.flatMap((path) => {
        if (!isAbsolute(path)) {
            throw new SphairaError(fmt(_('paths must be absolute: {path}'), { path }));
        }
        const kind = kindOf(path);
        if (kind === 'folder') return [...filesBelow(path)].filter(isInstallable);
        if (kind !== 'file') throw new SphairaError(fmt(_('no such file or folder: {path}'), { path }));
        if (!isInstallable(path)) {
            throw new SphairaError(
                fmt(_('{name} is not one of {kinds}'), {
                    name: basename(path),
                    kinds: INSTALLABLE.join(', '),
                }),
            );
        }
        return [path];
    });
    const broken = files.find((path) => basename(path).includes('\n'));
    if (broken !== undefined) {
        throw new SphairaError(
            fmt(_('a file name with a line break cannot be offered: {name}'), {
                name: JSON.stringify(basename(broken)),
            }),
        );
    }
    if (files.length === 0) {
        throw new SphairaError(_('nothing to install: no .nsp .xci .nsz .xcz or .msp file found'));
    }
    return files;
}

export function offeredFile(path: string): OfferedFile {
    return {
        name: basename(path),
        open() {
            const fd = openSync(path, 'r');
            return {
                size: Number(fstatSync(fd).size),
                read(offset, length) {
                    const block = new Uint8Array(length);
                    let done = 0;
                    while (done < length) {
                        const got = readSync(fd, block, done, length - done, offset + done);
                        if (got === 0) break;
                        done += got;
                    }
                    return block.subarray(0, done);
                },
                close: () => closeSync(fd),
            };
        },
    };
}

/** Where an exported file goes. Follows links, and refuses one that leads out of `root`. */
function exportTarget(root: string, name: string): string {
    const segments = exportSegments(name);
    const base = realpathSync(root);
    const follow = (path: string): string => {
        if (kindOf(path, lstatSync as typeof statSync) === undefined) return path;
        let real: string | undefined;
        try {
            real = realpathSync(path);
        } catch {
            // A link to nowhere.
        }
        if (real === undefined || (real !== base && !real.startsWith(base + sep))) {
            throw new SphairaError(fmt(_('refusing the export name {name}'), { name: JSON.stringify(name) }));
        }
        return real;
    };
    const file = segments.pop() as string;
    let folder = base;
    for (const segment of segments) {
        folder = follow(join(folder, segment));
        if (kindOf(folder) === undefined) mkdirSync(folder);
    }
    return follow(join(folder, file));
}

/** Writes exported files below `root`, each under a `.temp` name until it is complete. */
export function exportInto(root: string): ExportSink {
    return (name) => {
        const target = exportTarget(root, name);
        // A cancelled export must never look finished, so the file is renamed only when complete.
        const temp = `${target}.temp`;
        const fd = openSync(temp, 'w');
        return {
            write(offset, block) {
                let done = 0;
                while (done < block.length) {
                    done += writeSync(fd, block, done, block.length - done, offset + done);
                }
            },
            finish(expected) {
                closeSync(fd);
                if (expected !== 0 && Number(statSync(temp).size) !== expected) return false;
                renameSync(temp, target);
                return true;
            },
            abandon: () => closeSync(fd),
        };
    };
}

/** Counts the titles below a folder into the library. A `.temp` file is a transfer that never finished. */
export function scanLibrary(library: TitleLibrary, folder: string): void {
    for (const path of filesBelow(folder)) {
        if (/\.(?:nsp|nsz)$/i.test(path)) library.add(basename(path));
    }
}
