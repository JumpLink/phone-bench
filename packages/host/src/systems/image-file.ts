// An image on this computer, or a part of a file that holds one.

import { closeSync, openSync, readSync, statSync } from 'node:fs';

import { InstallError } from '@phone-bench/core';
import type { ImageSource } from '@phone-bench/core';

/** Packed files are read in blocks of 4 kB; one call for each would take most of the time. */
const WINDOW = 256 * 1024;
const PIECE = 1024 * 1024;

const damaged = (): InstallError => new InstallError('the image is damaged');

export class ImageFileSource implements ImageSource {
    readonly bytes: number;
    private readonly file: number;
    private window = new Uint8Array();
    private windowAt = 0;

    /** `part` is where the image is in the file; without it the file is the image. */
    constructor(
        path: string,
        private readonly part?: { readonly start: number; readonly size: number },
    ) {
        const { size } = statSync(path);
        this.bytes = part?.size ?? size;
        if (part !== undefined && part.start + part.size > size) throw damaged();
        this.file = openSync(path, 'r');
    }

    read(at: number, length: number): Uint8Array {
        if (!Number.isSafeInteger(at) || at < 0 || length < 0 || at + length > this.bytes) throw damaged();
        if (at < this.windowAt || at + length > this.windowAt + this.window.length) {
            // A new one each time: what was given out before stays as it was.
            this.window = this.load(at, Math.min(Math.max(length, WINDOW), this.bytes - at));
            this.windowAt = at;
        }
        return this.window.subarray(at - this.windowAt, at - this.windowAt + length);
    }

    /** A part of it in pieces. */
    *pieces(at: number, length: number): Generator<Uint8Array> {
        for (let done = 0; done < length; done += PIECE) {
            yield this.read(at + done, Math.min(PIECE, length - done));
        }
    }

    close(): void {
        closeSync(this.file);
    }

    private load(at: number, length: number): Uint8Array<ArrayBuffer> {
        const bytes = new Uint8Array(length);
        const start = (this.part?.start ?? 0) + at;
        for (let filled = 0; filled < length;) {
            const count = readSync(this.file, bytes, filled, length - filled, start + filled);
            if (count === 0) throw damaged();
            filled += count;
        }
        return bytes;
    }
}
