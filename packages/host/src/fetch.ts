// The fetch: getting the payloads the bench needs.
//
// WHAT THIS IS. Four kinds of file come from four different places, and
// every one of them is pinned by size AND by SHA-256 before it is written
// into the library. The fetch is the only place in the bench that writes
// a payload, and the only place that talks to the network.
//
// THE FOUR SOURCES.
//
//   Apple's iBSS   out of Apple's own IPSW, read apart with HTTP range
//                  requests — the archive is 590 MiB and the member is
//                  154 KiB.
//   syringe's     out of the source tree at a pinned commit, read out of
//   payloads       the C array the file holds.
//   the exploits'  a binary file at a pinned commit.
//   shellcode
//   openiBoot     out of a tarball with one file in it.
//
// THE PIN IS THE PROMISE. The directory a payload is written to is named
// after its hash: the name of the directory says what is inside it, and a
// file that does not match the pin never gets there.

import { join } from 'node:path';

import { IBSS_DFU, LIMERA1N_SHELLCODE, OPENIBOOT, SHATTER_SHELLCODE, SYRINGE_PAYLOADS } from '@phone-bench/core';
import type { Pin } from '@phone-bench/core';

import { fileExists, writePinned } from './files.js';
import { httpGet, httpSize } from './http.js';
import {
    IBSS_DFU_MEMBER,
    IPSW_N90_URL,
    OPENIBOOT_SOURCE,
    SHELLCODE_SOURCES,
    SYRINGE_SOURCES,
    parseCArray,
} from './sources.js';
import { gzippedTarMember } from './gzip.js';
import {
    TOOLCHAIN_HINT,
    assembleLimera1nPayload,
    hasSyringeToolchain,
} from './syringe.js';
import { zipMember } from './zip.js';

/** What a fetch did with one payload. */
export interface FetchRecord {
    /** The name of the payload. */
    readonly name: string;
    /** Where it is in the library. */
    readonly path: string;
    /** What happened to it. */
    readonly action: 'downloaded' | 'present';
}

/** The error a failed fetch raises. */
export class FetchError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'FetchError';
    }
}

/**
 * Fetches every payload the boot chain needs.
 *
 * The payloads that are already in the library are left alone: the pin is
 * checked when a payload is USED, and a payload that is in the library
 * but broken is reported then.
 */
export async function fetchBootImages(root: string): Promise<FetchRecord[]> {
    const records: FetchRecord[] = [];

    records.push(await fetchIbssDfu(root));
    records.push(await fetchSyringe(root, 'ibss'));
    records.push(await fetchShellcode(root, 'shatter'));
    records.push(await fetchShellcode(root, 'limera1n'));
    records.push(await fetchOpeniboot(root));
    records.push(await fetchSyringeLimera1n(root));

    return records;
}

/**
 * Assembles syringe's limera1n payload and puts it in the library.
 *
 * THIS IS NOT A DOWNLOAD. greenpois0n's syringe ships the payload as
 * source (`limera1n.S`), so the bench assembles it at a pinned commit
 * with the ARM assembler. The result is checked against the pin before it
 * is written, so a binutils that assembles the source differently is
 * refused instead of being sent to the device.
 *
 * THE PIN IS THE POINT. The other file called "limera1n" — ipwndfu's
 * 368-byte shellcode — is a different program, and passing it here is
 * what the size check catches.
 */
export async function fetchSyringeLimera1n(root: string): Promise<FetchRecord> {
    const pin = SYRINGE_PAYLOADS.limera1n;
    const target = join(root, 'payloads/syringe', pin.sha256.slice(0, 16), pin.fileName);
    if (exists(target)) {
        return { name: 'limera1n', path: target, action: 'present' };
    }

    if (!hasSyringeToolchain()) {
        throw new FetchError(
            `syringe's limera1n payload has to be assembled, and ${TOOLCHAIN_HINT}`,
        );
    }

    const built = assembleLimera1nPayload();
    writePinned(target, built.data, pin, "syringe's limera1n payload");
    return { name: 'limera1n', path: target, action: 'downloaded' };
}

/**
 * Fetches Apple's iBSS DFU image out of the firmware archive.
 *
 * The archive is read apart: the central directory at its end says where
 * the member is, and only the member's bytes are fetched.
 */
export async function fetchIbssDfu(root: string): Promise<FetchRecord> {
    const pin: Pin = IBSS_DFU;
    const target = join(root, 'images', pin.sha256.slice(0, 16), pin.fileName);
    if (exists(target)) {
        return { name: IBSS_DFU_MEMBER, path: target, action: 'present' };
    }

    const total = await httpSize(IPSW_N90_URL);
    const data = await zipMember(
        async (start, end) => {
            const response = await httpGet(IPSW_N90_URL, { start, end });
            return response.body;
        },
        total,
        IBSS_DFU_MEMBER,
    );
    writePinned(target, data, pin, "Apple's iBSS DFU image");
    return { name: IBSS_DFU_MEMBER, path: target, action: 'downloaded' };
}

/**
 * Fetches one of syringe's payloads.
 *
 * The payloads are C arrays in the source tree, so the bytes are read out
 * of the array — the file's text is not what the device gets.
 */
export async function fetchSyringe(root: string, name: 'ibss' | 'iboot'): Promise<FetchRecord> {
    const pin = SYRINGE_PAYLOADS[name];
    const source = SYRINGE_SOURCES[name];
    const target = join(root, source.kind, pin.sha256.slice(0, 16), pin.fileName);
    if (exists(target)) {
        return { name, path: target, action: 'present' };
    }

    const response = await httpGet(source.url);
    const data = parseCArray(new TextDecoder('utf-8').decode(response.body));
    writePinned(target, data, pin, `syringe's ${name} payload`);
    return { name, path: target, action: 'downloaded' };
}

/**
 * Fetches the shellcode of one bootrom exploit.
 *
 * The pin is in @phone-bench/core: the bytes are a fact about the
 * protocol, and the fetch only decides where they come from.
 */
export async function fetchShellcode(root: string, exploit: 'shatter' | 'limera1n'): Promise<FetchRecord> {
    const source = SHELLCODE_SOURCES[exploit];
    const pin: Pin = exploit === 'shatter' ? SHATTER_SHELLCODE : LIMERA1N_SHELLCODE;
    const target = join(root, source.kind, pin.sha256.slice(0, 16), pin.fileName);
    if (exists(target)) {
        return { name: exploit, path: target, action: 'present' };
    }

    const response = await httpGet(source.url);
    writePinned(target, response.body, pin, `the ${exploit} shellcode`);
    return { name: exploit, path: target, action: 'downloaded' };
}

/**
 * Fetches the openiBoot image.
 *
 * The pin is the hash of the file INSIDE the tarball, not of the tarball:
 * the tarball carries a timestamp, so its own hash says nothing about the
 * image.
 */
export async function fetchOpeniboot(root: string): Promise<FetchRecord> {
    const pin: Pin = OPENIBOOT;
    const target = join(root, OPENIBOOT_SOURCE.kind, pin.sha256.slice(0, 16), pin.fileName);
    if (exists(target)) {
        return { name: pin.fileName, path: target, action: 'present' };
    }

    const response = await httpGet(OPENIBOOT_SOURCE.url);
    const data = gzippedTarMember(response.body, OPENIBOOT_SOURCE.fileName);
    writePinned(target, data, pin, 'the openiBoot image');
    return { name: pin.fileName, path: target, action: 'downloaded' };
}

/** Whether a file is there. */
function exists(path: string): boolean {
    return fileExists(path);
}
