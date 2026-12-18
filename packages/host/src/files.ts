// The files on this machine.
//
// WHY NOT `node:fs` DIRECTLY. It works, but the bench's file handling has
// three rules of its own that the CLI needs to follow everywhere:
//
//   - A payload is only ever READ when it matches its pin. The rule lives
//     in one place, so it cannot be forgotten in one command and kept in
//     another.
//   - A file that is written goes to a staging file first and is moved
//     into place afterwards, so a half-written file is never mistaken for
//     a finished one.
//   - The directory a payload lives in is named after its hash, so the
//     name of the directory IS the promise about the content.

import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { sha256Hex } from '@phone-bench/core';
import type { Pin } from '@phone-bench/core';

/** The error a file problem raises. */
export class PayloadError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'PayloadError';
    }
}

/**
 * Reads a file and checks it against its pin.
 *
 * The size AND the SHA-256, not one of them: the size catches a truncated
 * file, the hash catches a different file of the right size.
 */
export function readPinned(path: string, pin: Pin, what: string): Uint8Array<ArrayBuffer> {
    let data: Uint8Array;
    try {
        data = readFileSync(path);
    } catch (error) {
        throw new PayloadError(
            `${what} is missing at ${path}; run 'phone-bench apple-fetch' first`,
        );
    }
    const bytes = Uint8Array.from(data);
    if (bytes.length !== pin.bytes) {
        throw new PayloadError(
            `${what} at ${path} is ${bytes.length} bytes, but the pin says ${pin.bytes}`,
        );
    }
    const digest = sha256Hex(bytes);
    if (digest !== pin.sha256) {
        throw new PayloadError(
            `${what} at ${path} has the SHA-256 ${digest}, but the pin says ${pin.sha256}`,
        );
    }
    return bytes;
}

/**
 * Writes a file and checks it against its pin before it is put in place.
 *
 * The bytes go to a staging file next to the target and are moved into
 * place only after the check passed. A download that was cut short leaves
 * a staging file behind, not a payload that looks finished.
 */
export function writePinned(path: string, data: Uint8Array, pin: Pin, what: string): void {
    if (data.length !== pin.bytes) {
        throw new PayloadError(
            `${what} is ${data.length} bytes, but the pin says ${pin.bytes}`,
        );
    }
    const digest = sha256Hex(data);
    if (digest !== pin.sha256) {
        throw new PayloadError(
            `${what} has the SHA-256 ${digest}, but the pin says ${pin.sha256}`,
        );
    }

    mkdirSync(dirname(path), { recursive: true });
    const staging = `${path}.part`;
    writeFileSync(staging, data);
    renameSync(staging, path);
}

/** Whether a file exists. */
export function fileExists(path: string): boolean {
    try {
        readFileSync(path);
        return true;
    } catch {
        return false;
    }
}

/** The directory of a payload, if the payload is there. */
export function existingPath(paths: readonly string[]): string | undefined {
    for (const path of paths) {
        if (fileExists(path)) return path;
    }
    return undefined;
}

/** The paths a payload may live at, with the hash-named directory first. */
export function candidatePaths(root: string, kind: string, pin: Pin): string[] {
    const sha16 = pin.sha256.slice(0, 16);
    return [
        join(root, kind, sha16, pin.fileName),
        join(root, kind, pin.fileName),
    ];
}
