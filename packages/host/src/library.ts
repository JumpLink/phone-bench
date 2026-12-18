// The payload library: where the bench keeps what it fetched.
//
// WHAT THIS IS. The bench needs four kinds of file: Apple's own iBSS DFU
// image, syringe's patched iBSS and limera1n shellcode, the openiBoot image
// and the bootrom exploits' shellcode. Each one is fetched once, verified
// against a pinned SHA-256, and kept in a directory that is named after
// that hash.
//
// WHY THE HASH IS A DIRECTORY NAME. A payload whose name says what it is
// can be replaced by another file with the same name; a payload in a
// directory named after its hash cannot, because the name is the promise.
// The pin is checked again on every load, so a file that was corrupted on
// disk is refused rather than sent to the device.
//
// WHERE THE LIBRARY LIVES. The XDG data directory: `$XDG_DATA_HOME`, or
// `~/.local/share` when that is not set. The layout is
//
//   <data>/phone-bench/apple/images/<sha16>/<file>
//   <data>/phone-bench/apple/payloads/syringe/<sha16>/<file>
//   <data>/phone-bench/apple/payloads/openiboot-prebuilt/<sha16>/<file>
//   <data>/phone-bench/apple/payloads/shatter/<sha16>/<file>
//   <data>/phone-bench/apple/payloads/limera1n/<sha16>/<file>

import { join } from 'node:path';

import type { PayloadKind, Pin } from '@phone-bench/core';

/** The name of the library inside the data directory. */
export const LIBRARY_NAME = 'phone-bench/apple';

/** The name of the library inside the data directory. */
export const APPLE_LIBRARY = LIBRARY_NAME;

/**
 * The kind of payload a file is.
 *
 * The union lives in @phone-bench/core: the chain says which kind each of
 * its files belongs to, and the host writes the paths.
 */
export type { PayloadKind } from '@phone-bench/core';

/**
 * The directory the bench keeps its payloads in.
 *
 * The XDG data directory — `$XDG_DATA_HOME`, or `~/.local/share` when that
 * is not set. The same rule the Python tool follows, so the two share one
 * library.
 */
export function libraryRoot(dataHome: string | undefined, home: string): string {
    const base = dataHome !== undefined && dataHome !== '' ? dataHome : join(home, '.local', 'share');
    return join(base, LIBRARY_NAME);
}

/**
 * The paths a payload may live at, most specific first.
 *
 * The first entry is the layout the bench writes. The others are the
 * layouts the older Python tool used, so a library that was filled by
 * `phone-bench apple-fetch` is readable without a migration.
 */
export function payloadPaths(
    root: string,
    kind: PayloadKind,
    pin: Pin,
    fileName: string = pin.fileName,
): string[] {
    const sha16 = pin.sha256.slice(0, 16);
    return [
        join(root, kind, sha16, fileName),
        join(root, kind, fileName),
    ];
}

/**
 * The path a payload is written to.
 *
 * The hash-named directory: the name of the directory is the promise about
 * the content.
 */
export function payloadTarget(root: string, kind: PayloadKind, pin: Pin, fileName: string = pin.fileName): string {
    return join(root, kind, pin.sha256.slice(0, 16), fileName);
}

/**
 * The path a download is staged at.
 *
 * The staging file lives OUTSIDE the hash-named directory: a file that is
 * still being downloaded must never be mistaken for a verified one.
 */
export function stagingPath(root: string, fileName: string): string {
    return join(root, 'staging', `${fileName}.part`);
}
