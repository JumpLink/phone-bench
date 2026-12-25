// Compares two stored captures: the images, and the files inside those of the drivers.
//
// The bench reads the images itself. So it needs no mount, no root and no tools for their file systems.

import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';

import {
    type DriverFile,
    type FileComparison,
    type ImageSource,
    InstallError,
    compareFiles,
    readDriverFiles,
    sameContent,
} from '@phone-bench/core';

import type { StoredCapture } from './api.js';

/** Packed files are read in blocks of 4 kB; one call for each would take most of the time. */
const WINDOW = 256 * 1024;
const PIECE = 1024 * 1024;
/** How long the bench works before it lets a window or a server do something else. */
const TURN_MS = 50;

export interface ImageComparison {
    readonly partition: string;
    readonly result: 'same' | 'changed' | 'only first' | 'only second';
}

export interface DriverComparison extends FileComparison {
    /** `vendor`, `odm` and so on. */
    readonly partition: string;
}

export interface CaptureComparison {
    readonly images: readonly ImageComparison[];
    readonly drivers: readonly DriverComparison[];
    readonly missing: readonly { readonly name: string; readonly error: string }[];
}

class OpenImage implements ImageSource {
    readonly bytes: number;
    private readonly file: number;
    private window = new Uint8Array();
    private start = 0;

    constructor(path: string) {
        this.bytes = statSync(path).size;
        this.file = openSync(path, 'r');
    }

    read(at: number, length: number): Uint8Array {
        if (!Number.isSafeInteger(at) || at < 0 || length < 0 || at + length > this.bytes) {
            throw new InstallError('the image is damaged');
        }
        if (at < this.start || at + length > this.start + this.window.length) {
            // A new one each time: what was given out before stays as it was.
            this.window = new Uint8Array(Math.min(Math.max(length, WINDOW), this.bytes - at));
            this.start = at;
            let filled = 0;
            while (filled < this.window.length) {
                const count = readSync(
                    this.file,
                    this.window,
                    filled,
                    this.window.length - filled,
                    at + filled,
                );
                if (count === 0) throw new InstallError('the image is damaged');
                filled += count;
            }
        }
        return this.window.subarray(at - this.start, at - this.start + length);
    }

    close(): void {
        closeSync(this.file);
    }
}

const plainName = (partition: string): string => partition.replace(/_[ab]$/, '');

/** One capture with its images open. */
class OpenCapture {
    private readonly open: OpenImage[] = [];

    constructor(private readonly stored: StoredCapture) {}

    private image(name: string): OpenImage {
        const image = new OpenImage(join(this.stored.path, name));
        this.open.push(image);
        return image;
    }

    images(): Map<string, { readonly sha256: string; readonly open: () => OpenImage }> {
        return new Map(
            this.stored.capture.images
                .filter(({ kind, partition }) => kind !== 'drivers' && /^\w+$/.test(partition))
                .map(({ partition, sha256 }) => [
                    plainName(partition),
                    { sha256, open: () => this.image(`${partition}.img`) },
                ]),
        );
    }

    /** For each partition with drivers, how to read its files. */
    drivers(): Map<string, () => DriverFile[]> {
        const { images, files } = this.stored.capture;
        const found = new Map<string, () => DriverFile[]>();
        if (files !== undefined && /^[\w-]+\.tar$/.test(files.name)) {
            for (const file of readDriverFiles(this.image(files.name))) {
                const cut = file.path.indexOf('/');
                if (cut === -1) continue;
                const partition = file.path.slice(0, cut);
                const own = found.get(partition)?.() ?? [];
                own.push({ ...file, path: file.path.slice(cut + 1) });
                found.set(partition, () => own);
            }
        }
        for (const { kind, partition } of images) {
            if (kind !== 'drivers' || !/^\w+$/.test(partition)) continue;
            found.set(plainName(partition), () => readDriverFiles(this.image(`${partition}.img`)));
        }
        return found;
    }

    close(): void {
        for (const image of this.open) image.close();
    }
}

function* piecesOf(image: ImageSource, bytes: number): Generator<Uint8Array> {
    for (let at = 0; at < bytes; at += PIECE) yield image.read(at, Math.min(PIECE, bytes - at));
}

/** A download holds an image, a phone the whole partition: the rest of that is empty. */
function sameImage(first: ImageSource, second: ImageSource): boolean {
    const [short, large] = first.bytes < second.bytes ? [first, second] : [second, first];
    if (!sameContent(piecesOf(short, short.bytes), piecesOf(large, short.bytes))) return false;
    for (let at = short.bytes; at < large.bytes; at += PIECE) {
        const rest = large.read(at, Math.min(PIECE, large.bytes - at));
        if (rest.some((byte) => byte !== 0)) return false;
    }
    return true;
}

/** Makes room for other work now and then. */
function breather(): () => Promise<void> {
    let since = Date.now();
    return async () => {
        if (Date.now() - since < TURN_MS) return;
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        since = Date.now();
    };
}

const byName = (a: readonly [string, unknown], b: readonly [string, unknown]): number =>
    a[0] < b[0] ? -1 : 1;

/** Two models can be compared as well: phones with the same processor share much. */
export async function compareCaptures(
    firstStored: StoredCapture,
    secondStored: StoredCapture,
): Promise<CaptureComparison> {
    const first = new OpenCapture(firstStored);
    const second = new OpenCapture(secondStored);
    const pause = breather();
    const images: ImageComparison[] = [];
    const drivers: DriverComparison[] = [];
    const missing: { name: string; error: string }[] = [];
    const attempt = async (name: string, work: () => Promise<void>): Promise<void> => {
        try {
            await work();
        } catch (error) {
            missing.push({
                name,
                error: error instanceof InstallError ? error.message : 'the image is damaged',
            });
        }
    };
    try {
        const otherImages = second.images();
        for (const [partition, one] of [...first.images()].sort(byName)) {
            const other = otherImages.get(partition);
            otherImages.delete(partition);
            await attempt(partition, async () => {
                if (other === undefined) images.push({ partition, result: 'only first' });
                else {
                    const same = one.sha256 === other.sha256 || sameImage(one.open(), other.open());
                    images.push({ partition, result: same ? 'same' : 'changed' });
                }
            });
            await pause();
        }
        for (const partition of otherImages.keys()) images.push({ partition, result: 'only second' });
        const otherDrivers = second.drivers();
        for (const [partition, files] of [...first.drivers()].sort(byName)) {
            const others = otherDrivers.get(partition);
            if (others === undefined) continue;
            await attempt(partition, async () => {
                drivers.push({ partition, ...(await compareFiles(files(), others(), pause)) });
            });
        }
        return { images, drivers, missing };
    } finally {
        first.close();
        second.close();
    }
}
