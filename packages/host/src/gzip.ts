// One file of a gzipped tar archive.
//
// WHY GZIP IS ITS OWN STEP. The openiBoot image comes as a `.tar.gz`:
// gzip wraps the tar. The two layers are read apart in two steps, each
// with its own check:
//
//   - the gzip layer carries a CRC-32 of the bytes it held and their
//     length, so a truncated download is caught there,
//   - the tar layer has to hold the member completely, so a tarball that
//     was cut short is caught there.
//
// The pin is the hash of the file INSIDE the archive, not of the archive:
// a tarball carries a timestamp, so its own hash says nothing about the
// image.

import { gunzipSync } from 'node:zlib';

import { tarMember } from './tar.js';

/** The error a broken archive raises. */
export class GzipError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'GzipError';
    }
}

/**
 * Unpacks one file of a gzipped tar archive.
 *
 * The name is matched exactly, and the bytes are checked against the size
 * the member's tar header holds.
 */
export function gzippedTarMember(archive: Uint8Array, member: string): Uint8Array {
    let tar: Buffer;
    try {
        tar = gunzipSync(archive);
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new GzipError(`the gzip archive could not be unpacked: ${reason}`);
    }
    return tarMember(new Uint8Array(tar.buffer, tar.byteOffset, tar.byteLength), member);
}
