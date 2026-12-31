// The Nintendo Switch RCM protocol: the payload envelope, the USB upload and
// the target selection.
//
// WHAT THIS IS. A Switch in RCM mode (recovery mode, entered with a jig on
// the right Joy-Con rail) is Tegra's bootROM listening on USB 0955:7321. The
// bootROM reads a "command" and then a payload over its USB stack; the
// envelope below is the exact shape it expects, and it is byte-exact or the
// console silently ignores it.
//
// THE TRICK IN THE ENVELOPE. RCM copies the payload into a DMA buffer and
// then runs the stack-copy request that overlaps it. The RCM payload address
// is 0x40010000 but the final payload is loaded at 0x40020000; fusee-nano's
// 92-byte intermezzo relocates it down, and the stack fill repeats the
// intermezzo location so the stack-copy lands on it.
//
// WHY IT IS HERE AND NOT IN THE HOST. The bytes are the protocol. The host
// only supplies the USB connection: this module never enumerates a device,
// and a test drives it with a fake connection.

import { sha256Hex } from '../apple-dfu.js';
import { BenchError, UsageError } from '../errors.js';
import { _, fmt } from '../i18n.js';

/** The vendor and product id of a Switch in RCM mode. */
export const RCM_VENDOR = 0x0955;
export const RCM_PRODUCT = 0x7321;
export const RCM_USB_ID = '0955:7321';

/** The 680-byte RCM command header. */
export const RCM_HEADER_SIZE = 680;
/** Where the bootROM maps the payload. */
export const RCM_PAYLOAD_ADDR = 0x40010000;
/** Where the intermezzo has to end up. */
export const INTERMEZZO_LOCATION = 0x4001f000;
/** Where RCM loads the payload before the intermezzo moves it. */
export const PAYLOAD_LOAD_BLOCK = 0x40020000;
/** The stack-copy length the trigger asks for. */
export const RCM_MAX_TRANSFER = 0x30298;
/** Where the final payload starts in the envelope. */
export const PAYLOAD_OFFSET = RCM_HEADER_SIZE + (PAYLOAD_LOAD_BLOCK - RCM_PAYLOAD_ADDR);
// TegraRcmSmash caps the completed, padded envelope at 192 KiB. Keep that
// conservative limit and reject larger input instead of truncating it.
export const MAX_ENVELOPE_BYTES = 192 * 1024;
export const MAX_PAYLOAD_BYTES = MAX_ENVELOPE_BYTES - PAYLOAD_OFFSET;
/** The bulk transfer size of the RCM protocol. */
export const SEND_CHUNK_SIZE = 0x1000;
/** How many bytes the trigger has the console copy from the high DMA buffer. */
export const STACK_COPY_LENGTH = 0x7000;
/** The USB transfer timeout in milliseconds. */
export const USB_TIMEOUT_MS = 1000;
export const RCM_POLL_INTERVAL_SECONDS = 0.25;
export const DEFAULT_RCM_WAIT_SECONDS = 120;
export const MAX_RCM_WAIT_SECONDS = 3600;
/** The host controllers whose URB path RCM injection is written for. */
export const SUPPORTED_CONTROLLERS: ReadonlySet<string> = new Set(['xhci_hcd', 'dwc_otg']);

// hekate keeps a boot_cfg_t right after its 0x94-byte relocator and reads it on
// start: "Boot from ID" picks an ini entry by its id=, "Nyx UMS" opens the USB
// card reader. Switchroot's r2p driver fills the same block for warm reboots.
// The version block with the "ICTC" magic follows it directly.
export const HEKATE_BOOT_CFG_OFFSET = 0x94;
export const HEKATE_BOOT_CFG_SIZE = 0x84;
export const HEKATE_IPL_MAGIC = 'ICTC';
export const HEKATE_BOOT_CFG_AUTOBOOT_EN = 0x01;
export const HEKATE_BOOT_CFG_FROM_ID = 0x04;
export const HEKATE_EXTRA_CFG_NYX_UMS = 0x20;
export const HEKATE_UMS_TARGETS: Readonly<Record<string, number>> = { sd: 0 };
export const HEKATE_ENTRY_ID = /^[A-Za-z0-9_-]{1,7}$/;

// fusee-nano's 92-byte relocation stub, pinned to commit
// f35caa7a1c7e5266d903004b3d884482849bcc6d. Its MIT notice is in
// LICENSE.fusee-nano. The hash is checked by the tests and before each upload.
export const INTERMEZZO = Uint8Array.from(
    '44009fe50111a0e340209fe5002042e0080000eb0101a0e310ff2fe10000a0e12c009fe52c109fe50228a0e3010000eb20009fe510ff2fe1043090e4043081e4042052e2fbffff1a1eff2fe120f001405cf001400000024000000140'.match(
        /../g,
    ) ?? [],
    (pair) => Number.parseInt(pair, 16),
);
export const INTERMEZZO_SHA256 = '124516b82e0082db7305786fa26e0537fc342e5b8db537d7195553ad45b15bdc';
const INTERMEZZO_LENGTH = 92;

/** What the RCM upload needs from a USB connection: the protocol state machine. */
export interface RcmConnection {
    /** Reads the bootROM's 16-byte device id; it is protocol state, never logged. */
    readDeviceId(): Promise<Uint8Array>;
    /** Writes one bulk chunk of at most `SEND_CHUNK_SIZE` bytes. */
    writeChunk(data: Uint8Array): Promise<void>;
    /** Sends the stack-copy trigger and answers the URB's status. */
    trigger(length: number): Promise<number>;
}

/**
 * One RCM console, as the protocol side knows it.
 *
 * The identity is the USB topology, not a serial number: two consoles in RCM
 * have the same ids and no serial at all, so the port is the only name that
 * tells them apart, and it is also the lease name.
 */
export interface RcmTarget {
    /** The sysfs device name, e.g. `1-2.3`. */
    readonly sysfsName: string;
    /** The port path the bootROM reports, e.g. `2.3`. */
    readonly portPath: string;
    readonly bus: number;
    readonly address: number;
    readonly vendor: number;
    readonly product: number;
    /** The host controller driver in the ancestor chain, when one was found. */
    readonly controller: string | null;
}

/** The lease and report name of a console: dots become underscores so 1-2.3 and 1-2-3 cannot share a lock. */
export function deviceId(device: RcmTarget): string {
    return `switch-${device.sysfsName.replaceAll('.', '_')}`;
}

/** The usbdevfs node of a device, e.g. `/dev/bus/usb/001/003`. */
export function usbfsPath(device: RcmTarget): string {
    return `/dev/bus/usb/${String(device.bus).padStart(3, '0')}/${String(device.address).padStart(3, '0')}`;
}

/** Selects exactly one device. Never falls back to the first match. */
export function selectDevice<T extends RcmTarget>(
    devices: readonly T[],
    options: { deviceId?: string; port?: string } = {},
): T {
    const { deviceId: wantedId, port } = options;
    let matches: readonly T[];
    if (wantedId !== undefined) matches = devices.filter((device) => deviceId(device) === wantedId);
    else if (port !== undefined) {
        matches = devices.filter((device) => device.sysfsName === port || device.portPath === port);
    } else matches = devices;
    if (matches.length === 0) {
        const selector = wantedId ?? port;
        if (selector !== undefined && selector !== '') {
            throw new BenchError(fmt(_('no RCM device matches {selector}'), { selector }));
        }
        throw new BenchError(
            _('no Nintendo Switch in RCM mode found; check the cable, RCM jig and USB port'),
        );
    }
    if (matches.length !== 1) {
        const identities = matches.map((device) => deviceId(device)).join(', ');
        throw new BenchError(
            fmt(_('multiple RCM devices match: {devices}; select one with --device or --port'), {
                devices: identities,
            }),
        );
    }
    return matches[0] as T;
}

/** Refuses a console that hangs on a controller the URB path does not support. */
export function requireSupportedController(device: RcmTarget): void {
    if (device.controller !== null && SUPPORTED_CONTROLLERS.has(device.controller)) return;
    throw new BenchError(
        fmt(
            _(
                'RCM injection needs an xHCI or dwc_otg USB controller; this device uses {controller}. Try a USB 3 port.',
            ),
            { controller: device.controller ?? _('an unknown controller') },
        ),
    );
}

/** What a wait recorded, for the JSON answer. */
export interface WaitRecord {
    readonly timeout_seconds: number;
    readonly elapsed_seconds: number;
    readonly attempts: number;
}

/**
 * Waits for one unambiguous RCM target without opening USB.
 *
 * The seams are the discovery, the clock and the sleep, so a test runs a
 * whole wait without a device or a real second.
 */
export function waitForRcmDevice<T extends RcmTarget>(options: {
    deviceId?: string;
    port?: string;
    timeoutSeconds?: number;
    discover: () => T[];
    clock?: () => number;
    sleep?: (seconds: number) => void;
    requireController?: (device: T) => void;
}): { device: T; record: WaitRecord } {
    const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_RCM_WAIT_SECONDS;
    const clock = options.clock ?? (() => Date.now() / 1000);
    const sleep = options.sleep ?? (() => undefined);
    const requireController = options.requireController ?? requireSupportedController;
    const { deviceId: wantedId, port } = options;
    if (!(timeoutSeconds >= 1 && timeoutSeconds <= MAX_RCM_WAIT_SECONDS)) {
        throw new UsageError(
            fmt(_('RCM wait timeout must be between 1 and {limit} seconds'), {
                limit: MAX_RCM_WAIT_SECONDS,
            }),
        );
    }
    const started = clock();
    let attempts = 0;
    const selector = wantedId ?? port;
    for (;;) {
        attempts += 1;
        const devices = options.discover();
        let selected: T | undefined;
        if (selector !== undefined && selector !== '') {
            const matches = devices.filter(
                (device) =>
                    (wantedId !== undefined && deviceId(device) === wantedId) ||
                    (port !== undefined && (device.sysfsName === port || device.portPath === port)),
            );
            if (matches.length > 1) {
                const identities = matches.map((device) => deviceId(device)).join(', ');
                throw new BenchError(
                    fmt(_('multiple RCM devices match: {devices}; select one with --device or --port'), {
                        devices: identities,
                    }),
                );
            }
            selected = matches[0];
        } else {
            if (devices.length > 1) {
                const identities = devices.map((device) => deviceId(device)).join(', ');
                throw new BenchError(
                    fmt(_('multiple RCM devices match: {devices}; select one with --device or --port'), {
                        devices: identities,
                    }),
                );
            }
            selected = devices[0];
        }
        if (selected !== undefined) {
            requireController(selected);
            return {
                device: selected,
                record: {
                    timeout_seconds: timeoutSeconds,
                    elapsed_seconds: Math.round((clock() - started) * 1000) / 1000,
                    attempts,
                },
            };
        }
        const elapsed = clock() - started;
        if (elapsed >= timeoutSeconds) {
            if (selector !== undefined && selector !== '') {
                throw new BenchError(
                    fmt(
                        _(
                            'no Nintendo Switch in RCM mode matching {target} appeared within {timeout} seconds',
                        ),
                        { target: selector, timeout: timeoutSeconds },
                    ),
                );
            }
            throw new BenchError(
                fmt(_('no Nintendo Switch in RCM mode appeared within {timeout} seconds'), {
                    timeout: timeoutSeconds,
                }),
            );
        }
        sleep(Math.min(RCM_POLL_INTERVAL_SECONDS, timeoutSeconds - elapsed));
    }
}

/** Builds the RCM command, stack fill, relocator and final payload. */
export function buildEnvelope(payload: Uint8Array): Uint8Array {
    if (payload.length === 0) throw new UsageError(_('payload is empty'));
    if (payload.length > MAX_PAYLOAD_BYTES) {
        throw new UsageError(
            fmt(_('payload is {size} bytes; the workbench limit is {limit} bytes'), {
                size: payload.length,
                limit: MAX_PAYLOAD_BYTES,
            }),
        );
    }
    if (INTERMEZZO.length !== INTERMEZZO_LENGTH) {
        throw new BenchError(_('the embedded RCM relocator has the wrong size'));
    }
    if (sha256Hex(INTERMEZZO) !== INTERMEZZO_SHA256) {
        throw new BenchError(_('the embedded RCM relocator failed its checksum'));
    }

    const stackWords = (INTERMEZZO_LOCATION - RCM_PAYLOAD_ADDR) / 4;
    const envelopeLength = Math.ceil((PAYLOAD_OFFSET + payload.length) / SEND_CHUNK_SIZE) * SEND_CHUNK_SIZE;
    const envelope = new Uint8Array(envelopeLength);
    const view = new DataView(envelope.buffer);
    view.setUint32(0, RCM_MAX_TRANSFER, true);
    let offset = RCM_HEADER_SIZE;
    for (let word = 0; word < stackWords; word += 1) {
        view.setUint32(offset, INTERMEZZO_LOCATION, true);
        offset += 4;
    }
    envelope.set(INTERMEZZO, offset);
    offset += INTERMEZZO.length;
    if (offset > PAYLOAD_OFFSET) {
        throw new BenchError(_('the RCM relocator overlaps the final payload area'));
    }
    envelope.set(payload, PAYLOAD_OFFSET);
    if (envelope.length > MAX_ENVELOPE_BYTES) {
        throw new BenchError(_('the padded RCM envelope exceeds the workbench limit'));
    }
    return envelope;
}

/** Counts envelope chunks plus a possible high-buffer switch chunk. */
export function transferChunkCount(envelope: Uint8Array): number {
    const chunks = envelope.length / SEND_CHUNK_SIZE;
    return chunks + (chunks % 2 === 0 ? 1 : 0);
}

/** Writes the envelope chunk by chunk and returns how many bytes went out. */
export async function uploadEnvelope(connection: RcmConnection, envelope: Uint8Array): Promise<number> {
    if (envelope.length === 0 || envelope.length % SEND_CHUNK_SIZE !== 0) {
        throw new BenchError(_('internal RCM envelope is not chunk aligned'));
    }
    let written = 0;
    let chunks = 0;
    for (let offset = 0; offset < envelope.length; offset += SEND_CHUNK_SIZE) {
        await connection.writeChunk(envelope.subarray(offset, offset + SEND_CHUNK_SIZE));
        written += SEND_CHUNK_SIZE;
        chunks += 1;
    }
    // RCM alternates two DMA buffers. The trigger must copy from the high buffer.
    if (chunks % 2 === 0) {
        await connection.writeChunk(new Uint8Array(SEND_CHUNK_SIZE));
        written += SEND_CHUNK_SIZE;
    }
    return written;
}

/** Encodes hekate's boot_cfg_t the way Switchroot's r2p driver fills it. */
export function hekateBootConfig(entryId?: string, ums?: string): Uint8Array {
    if ((entryId === undefined) === (ums === undefined)) {
        throw new UsageError(_('choose exactly one of a hekate entry ID or UMS'));
    }
    const config = new Uint8Array(HEKATE_BOOT_CFG_SIZE);
    config[0] = HEKATE_BOOT_CFG_AUTOBOOT_EN;
    if (entryId !== undefined) {
        if (!HEKATE_ENTRY_ID.test(entryId)) {
            throw new UsageError(
                fmt(_("a hekate entry ID has 1 to 7 ASCII letters, digits, '-' or '_': {id}"), {
                    id: entryId,
                }),
            );
        }
        config[0] = (config[0] as number) | HEKATE_BOOT_CFG_FROM_ID;
        for (let index = 0; index < entryId.length; index += 1) {
            config[4 + index] = entryId.charCodeAt(index);
        }
    } else {
        // eMMC targets would expose the console's own storage to the host.
        if (!(ums !== undefined && ums in HEKATE_UMS_TARGETS)) {
            throw new UsageError(fmt(_('unsupported hekate UMS target: {target}'), { target: String(ums) }));
        }
        config[3] = HEKATE_EXTRA_CFG_NYX_UMS;
        config[4] = HEKATE_UMS_TARGETS[ums] as number;
    }
    return config;
}

/** Writes a boot config into a verified hekate payload's storage block. */
export function applyHekateBootConfig(payload: Uint8Array, config: Uint8Array): Uint8Array {
    const end = HEKATE_BOOT_CFG_OFFSET + HEKATE_BOOT_CFG_SIZE;
    if (config.length !== HEKATE_BOOT_CFG_SIZE) {
        throw new BenchError(_('the hekate boot config has the wrong size'));
    }
    const magic = new TextEncoder().encode(HEKATE_IPL_MAGIC);
    const found = payload.subarray(end, end + magic.length);
    if (found.length !== magic.length || !found.every((byte, index) => byte === magic[index])) {
        throw new UsageError(_('the payload is not a hekate image with a boot config block'));
    }
    if (payload.subarray(HEKATE_BOOT_CFG_OFFSET, end).some((byte) => byte !== 0)) {
        throw new UsageError(_('the hekate payload already carries a boot config'));
    }
    const patched = new Uint8Array(payload);
    patched.set(config, HEKATE_BOOT_CFG_OFFSET);
    return patched;
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** Trims and lowercases a pin, refusing anything that is not 64 hex characters. */
export function normalizeExpectedSha256(value: string | undefined): string | undefined {
    if (value === undefined) return undefined;
    const normalized = value.trim().toLowerCase();
    if (!SHA256_PATTERN.test(normalized)) {
        throw new UsageError(_('expected SHA-256 must contain exactly 64 hexadecimal characters'));
    }
    return normalized;
}

/** Refuses a payload that does not match its pin. */
export function requirePayloadSha256(payload: Uint8Array, expected: string | undefined): void {
    if (expected === undefined) return;
    const actual = sha256Hex(payload);
    if (actual !== expected) {
        throw new BenchError(
            fmt(_('payload SHA-256 mismatch: expected {expected}, got {actual}'), {
                expected,
                actual,
            }),
        );
    }
}
