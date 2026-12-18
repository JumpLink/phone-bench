// Where the payloads come from.
//
// WHAT THIS IS. The pins (the size and the SHA-256 of every payload) live
// in @phone-bench/core, because they are a fact about the PROTOCOL: the
// chain only works with these bytes. This module is the other half — the
// facts about the SOURCES: which URL each payload comes from, at which
// commit, and how the bytes are pulled out of it.
//
// THE IPSW. Apple's iBSS DFU image lives inside a 590 MiB firmware
// archive. Downloading the archive to get 154 KiB is absurd, so the bytes
// are pulled out of it with HTTP range requests: the ZIP directory at the
// end of the archive says where the member is, and only that member's
// bytes are fetched.
//
// THE OTHER SOURCES. syringe's payloads are C arrays in its source tree
// (in headers under `include/payloads`), so they come from the raw file
// at a pinned commit. The openiBoot image comes as a tarball of one file.

import { LIMERA1N_SHELLCODE, SHATTER_SHELLCODE } from '@phone-bench/core';
import type { Pin } from '@phone-bench/core';

/**
 * The commit of ipwndfu the shellcode comes from.
 *
 * The shellcode is binary, so a commit is the only honest pin: the file's
 * content at a fixed point in the history.
 */
export const IPWNDFU_COMMIT = '0e28932ec6a2a570b10fd77e50bda4216418cd98';

/**
 * The commit of syringe the payloads come from.
 *
 * The patched iBSS and iBoot are C arrays in the source tree, so they are
 * read out of the sources at a fixed commit.
 */
export const SYRINGE_COMMIT = '2918b6e03dfa92fad766959c9f62747d903bfcdc';

/** Apple's iPhone 4 firmware archive — the source of the iBSS DFU image. */
export const IPSW_N90_URL =
    'http://appldnld.apple.com/iPhone4/061-7939.20100908.Lcyg3/iPhone3,1_4.1_8B117_Restore.ipsw';

/** The member of that archive that holds the iBSS DFU image. */
export const IBSS_DFU_MEMBER = 'Firmware/dfu/iBSS.n90ap.RELEASE.dfu';

/** The base of the raw files of GitHub repositories. */
export const RAW_GITHUB = 'https://raw.githubusercontent.com';

/** The URL of one file of the ipwndfu repository. */
export function ipwndfuUrl(path: string): string {
    return `${RAW_GITHUB}/axi0mX/ipwndfu/${IPWNDFU_COMMIT}/${path}`;
}

/** The URL of one file of the syringe repository. */
export function syringeUrl(path: string): string {
    return `${RAW_GITHUB}/archeYR/syringe/${SYRINGE_COMMIT}/${path}`;
}

/**
 * The shellcode of the bootrom exploits.
 *
 * ipwndfu ships both: the limera1n shellcode that syringe sends, and the
 * SHAtter shellcode that the first exploit of the same name sends. The
 * pins live in @phone-bench/core — the bytes are a fact about the
 * protocol, not about where they are fetched from.
 */
export const SHELLCODE_SOURCES = {
    limera1n: {
        url: LIMERA1N_SHELLCODE.url,
        fileName: LIMERA1N_SHELLCODE.fileName,
        kind: 'payloads/limera1n' as const,
    },
    shatter: {
        url: SHATTER_SHELLCODE.url,
        fileName: SHATTER_SHELLCODE.fileName,
        kind: 'payloads/shatter' as const,
    },
} as const;

/**
 * The sources of syringe's payloads.
 *
 * The patched iBSS and iBoot are C arrays in the source tree:
 * `include/payloads/iBSS.n90ap.h` and the iBoot beside it. They are
 * HEADERS, not `.c` files — the array is in the header, and the bytes are
 * read out of it. The file is not a binary.
 */
export const SYRINGE_SOURCES = {
    ibss: {
        url: syringeUrl('include/payloads/iBSS.n90ap.h'),
        fileName: 'iBSS.n90ap.h',
        kind: 'payloads/syringe' as const,
    },
    iboot: {
        url: syringeUrl('include/payloads/iBoot.n90ap.h'),
        fileName: 'iBoot.n90ap.h',
        kind: 'payloads/syringe' as const,
    },
} as const;

/**
 * The source of the openiBoot image.
 *
 * A tarball with one file in it: `iphone_4_openiboot.bin`. The pin is the
 * hash of the file INSIDE the tarball, not of the tarball — the tarball
 * carries a timestamp, so its own hash says nothing about the image.
 */
export const OPENIBOOT_SOURCE = {
    url: 'https://github.com/user-attachments/files/21811112/iphone_4_openiboot.bin.tar.gz',
    fileName: 'iphone_4_openiboot.bin',
    kind: 'payloads/openiboot-prebuilt' as const,
} as const;

/**
 * The bytes of a C array, as a source file holds it.
 *
 * syringe's payloads are C arrays: `const unsigned char iBSS_n90ap[] =
 * {0x0e, 0x0b, ...};`. The bytes are the `0x…` numbers of the file, in
 * order — the file's own text is not what the device gets.
 */
export function parseCArray(text: string): Uint8Array<ArrayBuffer> {
    const bytes: number[] = [];
    const pattern = /0x([0-9a-fA-F]{2})/g;
    let match = pattern.exec(text);
    while (match !== null) {
        bytes.push(Number.parseInt(match[1] as string, 16));
        match = pattern.exec(text);
    }
    if (bytes.length === 0) {
        throw new Error('the source holds no C array');
    }
    return new Uint8Array(bytes);
}

/**
 * What a fetch brings in.
 *
 * The pin is what the result must match; the source is where the bytes
 * come from.
 */
export interface FetchSource {
    /** Where the bytes come from. */
    readonly url: string;
    /** The name the payload is stored under. */
    readonly fileName: string;
    /** The kind of payload it is. */
    readonly kind: string;
    /** The pin the result must match. */
    readonly pin: Pin;
    /**
     * How the bytes are read out of the source.
     *
     * `raw` takes the body as it is — a binary file. `carray` takes the
     * `0x…` numbers of a C array out of a source file. `zip` takes one
     * member out of a ZIP archive, over range requests. `tar` takes one
     * file out of a tarball.
     */
    readonly kind_of_source: 'raw' | 'carray' | 'zip' | 'tar';
}
