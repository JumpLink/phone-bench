// The files inside the images of a capture: lists them, and takes copies of some out.
//
// Whoever brings another system to a phone needs single files of the maker, above all the firmware its chips load.

import { closeSync, mkdirSync, openSync, readdirSync, rmSync, writeSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';

import { InstallError, LARGEST_TOTAL, UsageError, _, driverArea, fmt } from '@phone-bench/core';
import type { DriverArea, DriverFile } from '@phone-bench/core';

import type { StoredCapture } from './api.js';
import { OpenCapture } from './compare.js';
import { messageOf } from './seams.js';

export interface FileChoice {
    /** Only this partition, such as `vendor` or `modem`. */
    readonly partition?: string;
    /** Only files with this in their path. */
    readonly path?: string;
    readonly area?: DriverArea;
}

export interface CaptureFile {
    readonly partition: string;
    readonly path: string;
    readonly bytes: number;
    readonly link?: string;
}

export interface CaptureFiles {
    readonly files: readonly CaptureFile[];
    /** What could not be copied, and why. */
    readonly missing: readonly { readonly name: string; readonly error: string }[];
}

/** The image names the path, so it must not lead out of the directory. */
function placeIn(directory: string, partition: string, path: string): string {
    const own = resolve(directory, partition);
    const place = resolve(own, path);
    if (!own.startsWith(resolve(directory) + sep) || !place.startsWith(own + sep)) {
        throw new InstallError('the image names a file outside of itself');
    }
    return place;
}

function copy(file: DriverFile, place: string): void {
    if (file.content === undefined)
        throw new InstallError(_('the bench cannot read how this file is packed'));
    mkdirSync(dirname(place), { recursive: true, mode: 0o700 });
    // Never over a file that is there: two names can differ in their letters only.
    const target = openSync(place, 'wx', 0o600);
    try {
        for (const piece of file.content()) {
            for (let at = 0; at < piece.length;) at += writeSync(target, piece, at, piece.length - at);
        }
    } catch (error) {
        rmSync(place);
        throw error;
    } finally {
        closeSync(target);
    }
}

function emptyDirectory(path: string): void {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (readdirSync(path).length > 0) throw new UsageError(fmt(_('{path} is not empty'), { path }));
}

/** Lists the chosen files; with `to` it also copies them into that new or empty directory. */
export function captureFiles(stored: StoredCapture, choice: FileChoice, to?: string): CaptureFiles {
    const { partition: only, path: part = '', area } = choice;
    if (to !== undefined) emptyDirectory(to);
    const open = new OpenCapture(stored);
    const files: CaptureFile[] = [];
    const missing: { name: string; error: string }[] = [];
    let total = 0;
    try {
        for (const [partition, read] of open.files()) {
            if (only !== undefined && only !== partition) continue;
            let inside: readonly DriverFile[];
            try {
                inside = read();
            } catch (error) {
                // Most firmware is one program and holds no files.
                if (only !== undefined) missing.push({ name: partition, error: messageOf(error) });
                continue;
            }
            for (const file of inside) {
                const { path, bytes, link } = file;
                if (!path.includes(part) || (area !== undefined && driverArea(path) !== area)) continue;
                total += bytes;
                if (total > LARGEST_TOTAL) throw new InstallError('the files are larger than any phone');
                try {
                    if (to !== undefined && link === undefined) copy(file, placeIn(to, partition, path));
                    files.push({ partition, path, bytes, ...(link !== undefined && { link }) });
                } catch (error) {
                    // A full disk stays full: the next file would only fail as well.
                    if ((error as { code?: string }).code === 'ENOSPC') throw error;
                    missing.push({ name: `${partition}/${path}`, error: messageOf(error) });
                }
            }
        }
    } finally {
        open.close();
    }
    return { files, missing };
}
