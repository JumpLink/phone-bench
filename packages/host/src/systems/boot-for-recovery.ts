// Writes an image for the `recovery` partition made from the boot image of a system. Touches no phone.

import GLib from 'gi://GLib';
import { closeSync, existsSync, openSync, rmSync, statSync, writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { InstallError, UsageError, _, fmt, recoveryFromBoot } from '@phone-bench/core';
import type { RecoveryFromBoot } from '@phone-bench/core';

import { hashPieces } from './files.js';
import { ImageFileSource } from './image-file.js';

const ZEROS = new Uint8Array(1024 * 1024);

export interface RecoveryImageFiles {
    readonly boot: string;
    readonly dtbo: string;
    /** A new file. */
    readonly to: string;
    /** The size of the recovery partition. */
    readonly bytes: number;
}

const hashes = {
    sha1: hashPieces(GLib.ChecksumType.SHA1),
    sha256: hashPieces(GLib.ChecksumType.SHA256),
};

function opened<T>(path: string, read: (source: ImageFileSource) => T): T {
    const file = resolve(path);
    if (!existsSync(file) || !statSync(file).isFile()) {
        throw new UsageError(fmt(_('there is no file {path}'), { path }));
    }
    const source = new ImageFileSource(file);
    try {
        return read(source);
    } finally {
        source.close();
    }
}

function write(path: string, { bytes, pieces }: RecoveryFromBoot): void {
    // Never over a file that is there: it could be the image it is made from.
    const file = openSync(path, 'wx', 0o600);
    try {
        let at = 0;
        const put = (data: Uint8Array): void => {
            for (let done = 0; done < data.length;) done += writeSync(file, data, done, data.length - done);
            at += data.length;
        };
        const fillTo = (end: number): void => {
            while (at < end) put(ZEROS.subarray(0, Math.min(ZEROS.length, end - at)));
        };
        for (const piece of pieces) {
            fillTo(piece.at);
            put(piece.bytes);
        }
        fillTo(bytes);
    } catch (error) {
        rmSync(path);
        if ((error as { code?: string }).code !== 'ENOSPC') throw error;
        throw new InstallError(_('there is not enough space on this computer for the image'));
    } finally {
        closeSync(file);
    }
}

/** Returns where the image is, and what is known about it. */
export function writeRecoveryImage({
    boot,
    dtbo,
    to,
    bytes,
}: RecoveryImageFiles): { readonly path: string } & Pick<RecoveryFromBoot, 'overlays' | 'fits'> {
    const path = resolve(to);
    if (existsSync(path)) throw new UsageError(fmt(_('there is a file {path} already'), { path: to }));
    if (!existsSync(dirname(path))) {
        throw new UsageError(fmt(_('there is no folder {path}'), { path: dirname(to) }));
    }
    const made = opened(boot, (bootImage) =>
        opened(dtbo, (dtboImage) => recoveryFromBoot(bootImage, dtboImage, bytes, hashes)),
    );
    write(path, made);
    return { path, overlays: made.overlays, fits: made.fits };
}
