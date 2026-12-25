// Compares two stored captures: the images, and the files inside those of the drivers.
//
// The bench reads the images itself. So it needs no mount, no root and no tools for their file systems.

import { join } from 'node:path';

import {
    type DriverFile,
    type FileComparison,
    type ImageKind,
    InstallError,
    compareFiles,
    readDriverFiles,
    sameContent,
} from '@phone-bench/core';

import type { StoredCapture } from './api.js';
import { ImageFileSource } from './image-file.js';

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

const plainName = (partition: string): string => partition.replace(/_[ab]$/, '');

/** One capture with its images open. */
export class OpenCapture {
    private readonly open: ImageFileSource[] = [];

    constructor(private readonly stored: StoredCapture) {}

    private image(name: string): ImageFileSource {
        const image = new ImageFileSource(join(this.stored.path, name));
        this.open.push(image);
        return image;
    }

    images(): Map<string, { readonly sha256: string; readonly open: () => ImageFileSource }> {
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
        return this.files(['drivers']);
    }

    /** For each partition of these kinds, how to read its files. Not every image of firmware holds some. */
    files(kinds: readonly ImageKind[] = ['drivers', 'firmware']): Map<string, () => DriverFile[]> {
        const { images, files } = this.stored.capture;
        const found = new Map<string, () => DriverFile[]>();
        if (files !== undefined && /^[\w-]+\.tar$/.test(files.name)) {
            for (const file of readDriverFiles(this.image(files.name))) {
                const cut = file.path.indexOf('/');
                const partition = file.path.slice(0, Math.max(cut, 0));
                // It becomes the name of a directory, so it is held to the same rule as an image.
                if (!/^\w+$/.test(partition)) continue;
                const own = found.get(partition)?.() ?? [];
                own.push({ ...file, path: file.path.slice(cut + 1) });
                found.set(partition, () => own);
            }
        }
        for (const { kind, partition } of images) {
            if (!kinds.includes(kind) || !/^\w+$/.test(partition)) continue;
            found.set(plainName(partition), () => readDriverFiles(this.image(`${partition}.img`)));
        }
        return found;
    }

    close(): void {
        for (const image of this.open) image.close();
    }
}

/** A download holds an image, a phone the whole partition: the rest of that is empty. */
function sameImage(first: ImageFileSource, second: ImageFileSource): boolean {
    const [short, large] = first.bytes < second.bytes ? [first, second] : [second, first];
    if (!sameContent(short.pieces(0, short.bytes), large.pieces(0, short.bytes))) return false;
    for (const rest of large.pieces(short.bytes, large.bytes - short.bytes)) {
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
