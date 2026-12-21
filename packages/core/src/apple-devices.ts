// The Apple bench's device model: what a device on USB is, which mode it is
// in, and what the next step for it is.
//
// This is the pure half of apple.py's discovery: the records are built from
// plain device facts, and the sysfs walk that produces those facts lives in
// @phone-bench/host. The records are apple.py's, key for key, because the
// MCP tools' JSON answers are a contract other agents read.

import {
    APPLE_VENDOR_ID,
    DFU_PRODUCT_ID,
    MODELS,
    RECOVERY_PRODUCT_ID,
    SOC_NAMES,
    exploitFor,
    findBootrom,
    parseDfuSerial,
    pwnedExploit,
} from './apple-dfu.js';
import type { Bootrom } from './apple-dfu.js';
import { _, fmt } from './i18n.js';
import { BenchError, UsageError } from './errors.js';

/** One Apple device on USB, as sysfs reports it. */
export interface AppleDevice {
    /** The port path, e.g. `1-3` or `1-3.2`. */
    readonly sysfsName: string;
    /** The bus number. */
    readonly bus: number;
    /** The device number on the bus. */
    readonly address: number;
    /** The USB vendor id, as a number. */
    readonly vendor: number;
    /** The USB product id, as four lower-case hex digits. */
    readonly product: string;
    /** The serial string, empty when the device has none. */
    readonly serial: string;
}

/** Which USB mode a device is in. */
export type AppleState = 'dfu' | 'recovery' | 'normal';

/** The mode a product id means: DFU, recovery, or anything else (iOS). */
export function appleDeviceState(device: AppleDevice): AppleState {
    if (device.product === hex4(DFU_PRODUCT_ID)) return 'dfu';
    if (device.product === hex4(RECOVERY_PRODUCT_ID)) return 'recovery';
    return 'normal';
}

/** The USB id of a device, e.g. `05ac:1227`. */
export function appleDeviceUsbId(device: AppleDevice): string {
    return `${hex4(APPLE_VENDOR_ID)}:${device.product}`;
}

/** The usbdevfs node of a device, e.g. `/dev/bus/usb/001/067`. */
export function appleDeviceUsbfsPath(device: AppleDevice): string {
    return `/dev/bus/usb/${pad3(device.bus)}/${pad3(device.address)}`;
}

/** The lease id of a device: `apple-dfu-` and its port path with `_` for `.`. */
export function appleDeviceId(device: AppleDevice): string {
    return `apple-dfu-${device.sysfsName.replaceAll('.', '_')}`;
}

/** The iOS facts a device reports before a trust decision. */
export interface LockdownDetails {
    readonly ProductType?: string;
    readonly ProductVersion?: string;
    readonly BuildVersion?: string;
    readonly HardwareModel?: string;
    readonly DeviceClass?: string;
}

/** The record of one device, as `apple_status` answers it. */
export interface AppleDeviceRecord {
    readonly state: AppleState;
    readonly usb: string;
    readonly number: number;
    readonly usb_id: string;
    readonly lease: string | null;
    readonly ios?: {
        readonly product: string | null;
        readonly version: string | null;
        readonly build: string | null;
        readonly board: string | null;
        readonly model: string | null;
    };
    readonly dfu?: Record<string, string>;
    readonly soc?: string | null;
    readonly secure_rom?: boolean;
    readonly pwned?: string | null;
    readonly exploit: { readonly name: string | null; readonly implemented: boolean } | null;
    readonly next_step: string | null;
}

/** How a record is built: the two machine parts are seams. */
export interface RecordHooks {
    /** Reads the lockdown details of a connected iOS device. */
    readonly lockdown?: (udid: string) => LockdownDetails;
    /** Who holds a device's lease, or null. */
    readonly lease?: (deviceId: string) => string | null;
}

/**
 * The record of one device.
 *
 * For an iOS device the lockdown details give the model and the version
 * without pairing; for a DFU or recovery device the serial gives the chip,
 * the SecureROM build and the pwned mark.
 */
export function deviceRecord(device: AppleDevice, hooks: RecordHooks = {}): AppleDeviceRecord {
    const state = appleDeviceState(device);
    const base = {
        state,
        usb: device.sysfsName,
        number: device.address,
        usb_id: appleDeviceUsbId(device),
        lease: hooks.lease?.(appleDeviceId(device)) ?? null,
    };

    if (state === 'normal') {
        const details =
            hooks.lockdown !== undefined && device.serial !== '' ? hooks.lockdown(device.serial) : {};
        const board = details.HardwareModel ?? null;
        const model = board !== null ? (MODELS[board]?.[0] ?? null) : null;
        return {
            ...base,
            ios: {
                product: details.ProductType ?? null,
                version: details.ProductVersion ?? null,
                build: details.BuildVersion ?? null,
                board,
                model,
            },
            exploit: { name: null, implemented: false },
            next_step: 'enter_dfu',
        };
    }

    const identity = parseDfuSerial(device.serial);
    const fields: Record<string, string | undefined> = {
        CPID: identity.cpid,
        CPRV: identity.cprv,
        BDID: identity.bdid,
        SRTG: identity.srtg,
        ECID: identity.ecid,
    };
    const dfu: Record<string, string> = {};
    for (const name of ['CPID', 'CPRV', 'BDID', 'SRTG', 'ECID'] as const) {
        const value = fields[name];
        if (value !== undefined) dfu[name] = value;
    }
    const bootrom = findBootrom(fields);
    const exploit = exploitFor(identity.cpid) ?? null;
    const pwned = pwnedExploit(device.serial) ?? null;

    let nextStep: string | null;
    if (exploit === null || !exploit.implemented) {
        nextStep = null;
    } else if (bootrom === undefined && pwned === null) {
        // LLB/iBSS DFU looks like SecureROM DFU and has the same chip id.
        nextStep = 'enter_dfu';
    } else if (pwned !== null) {
        nextStep = 'boot_payload';
    } else {
        nextStep = 'exploit';
    }

    return {
        ...base,
        dfu,
        soc: SOC_NAMES[identity.cpid] ?? null,
        secure_rom: bootrom !== undefined,
        pwned,
        exploit,
        next_step: nextStep,
    };
}

/** The answer of `apple_status`: every Apple device, in port order. */
export function statusRecord(
    devices: readonly AppleDevice[],
    hooks: RecordHooks = {},
): { devices: AppleDeviceRecord[] } {
    return { devices: devices.map((device) => deviceRecord(device, hooks)) };
}

/**
 * One sentence for a person: which mode the connection is in and what it
 * means for the bench.
 */
export function modeLabel(record: AppleDeviceRecord): string {
    if (record.state === 'normal') {
        const ios = record.ios;
        const model = ios?.model ?? ios?.product ?? _('Apple device');
        const version = ios?.version ?? '?';
        return fmt(_('{model}, iOS {version}: iOS is running, not DFU mode'), { model, version });
    }
    if (record.state === 'recovery') {
        // Plain recovery mode and iBSS after a pwned boot report the same
        // serial, so the bench tells only recovery mode; the chain starts
        // from pwned DFU in either case.
        return _('recovery mode: the cable picture or Apple logo, not DFU mode; hold Power and Home again');
    }
    const boot = record.dfu?.SRTG ?? '?';
    if (record.pwned !== null && record.pwned !== undefined) {
        return fmt(_('DFU mode, pwned ({pwned}), SecureROM {boot}: ready for the boot chain'), {
            pwned: record.pwned,
            boot,
        });
    }
    if (record.secure_rom === true) {
        return fmt(_('DFU mode, SecureROM {boot}, not pwned: ready for the bootrom exploit'), { boot });
    }
    return _('DFU mode without a SecureROM version (LLB/iBSS DFU): enter DFU mode again');
}

/** The record of a wait for DFU mode. */
export interface DfuWait {
    readonly timeout_seconds: number;
    readonly elapsed_seconds: number;
    readonly attempts: number;
    readonly states: readonly string[];
}

/** The longest a wait may run, in seconds. */
export const MAX_WAIT_SECONDS = 3600;

/** How often a wait looks at USB, in seconds. */
export const POLL_SECONDS = 0.25;

/** The hooks a wait needs: discovery is the machine, the rest is time. */
export interface WaitHooks {
    readonly discover: () => readonly AppleDevice[];
    readonly clock: () => number;
    readonly sleep: (seconds: number) => Promise<void> | void;
    readonly onChange?: (state: string) => void;
}

/**
 * Follows the USB states until one SecureROM DFU device is there.
 *
 * It opens nothing: the devices are the sysfs facts, so the wait is safe
 * while somebody holds the buttons.
 */
export async function waitForDfu(
    timeoutSeconds: number,
    hooks: WaitHooks,
    target: { readonly port?: string; readonly ecid?: string } = {},
): Promise<{ device: AppleDevice; wait: DfuWait }> {
    if (!(timeoutSeconds >= 1 && timeoutSeconds <= MAX_WAIT_SECONDS)) {
        throw new UsageError(
            fmt(_('DFU wait timeout must be between 1 and {limit} seconds'), { limit: MAX_WAIT_SECONDS }),
        );
    }
    const started = hooks.clock();
    let attempts = 0;
    const seen: string[] = [];
    for (;;) {
        attempts += 1;
        const devices = hooks.discover();
        const current =
            devices.map((device) => `${appleDeviceState(device)}@${appleDeviceUsbId(device)}`).join(',') ||
            'absent';
        if (current !== (seen.at(-1) ?? null)) {
            seen.push(current);
            hooks.onChange?.(current);
        }
        let matches = devices.filter(
            (device) =>
                appleDeviceState(device) === 'dfu' &&
                (target.port === undefined || device.sysfsName === target.port),
        );
        if (target.ecid !== undefined) {
            const wanted = target.ecid.toLowerCase();
            matches = matches.filter(
                (device) => (parseDfuSerial(device.serial).ecid ?? '').toLowerCase() === wanted,
            );
        }
        if (matches.length > 1) {
            throw new AppleDeviceError(
                fmt(_('multiple Apple devices are in DFU mode: {names}; select one with --port'), {
                    names: matches.map((device) => device.sysfsName).join(', '),
                }),
            );
        }
        if (matches.length === 1) {
            const elapsed = hooks.clock() - started;
            return {
                device: matches[0] as AppleDevice,
                wait: {
                    timeout_seconds: timeoutSeconds,
                    elapsed_seconds: round3(elapsed),
                    attempts,
                    states: seen,
                },
            };
        }
        const elapsed = hooks.clock() - started;
        if (elapsed >= timeoutSeconds) {
            throw new AppleDeviceError(
                fmt(_('no Apple device in DFU mode ({id}) appeared within {timeout} seconds'), {
                    id: `${hex4(APPLE_VENDOR_ID)}:${hex4(DFU_PRODUCT_ID)}`,
                    timeout: timeoutSeconds,
                }),
            );
        }
        await hooks.sleep(Math.min(POLL_SECONDS, timeoutSeconds - elapsed));
    }
}

/** The one DFU device among the discovered ones. */
export function selectDfu(
    devices: readonly AppleDevice[],
    target: { readonly port?: string; readonly ecid?: string } = {},
): AppleDevice {
    let matches = devices.filter(
        (device) =>
            appleDeviceState(device) === 'dfu' &&
            (target.port === undefined || device.sysfsName === target.port),
    );
    if (target.ecid !== undefined) {
        const wanted = target.ecid.toLowerCase();
        matches = matches.filter(
            (device) => (parseDfuSerial(device.serial).ecid ?? '').toLowerCase() === wanted,
        );
    }
    if (matches.length === 0) {
        throw new AppleDeviceError(
            _("no Apple device in DFU mode found; run 'phone-bench apple-dfu-enter' and follow its steps"),
        );
    }
    if (matches.length !== 1) {
        throw new AppleDeviceError(
            fmt(_('multiple Apple devices are in DFU mode: {names}; select one with --port'), {
                names: matches.map((device) => device.sysfsName).join(', '),
            }),
        );
    }
    return matches[0] as AppleDevice;
}

/** What `apple_watch` waits for. */
export type WatchTarget = 'dfu' | 'pwned' | 'recovery' | 'normal' | 'secure_rom' | 'fresh_dfu';

/** The answer of a watch. */
export interface WatchResult {
    readonly until: WatchTarget;
    readonly reached: boolean;
    readonly elapsed_seconds: number;
    readonly devices: readonly AppleDeviceRecord[];
}

/** The hooks a watch needs. */
export interface WatchHooks {
    readonly read: () => { devices: readonly AppleDeviceRecord[] };
    readonly clock: () => number;
    readonly sleep?: (milliseconds: number) => Promise<void> | void;
    readonly onChange?: (devices: readonly AppleDeviceRecord[]) => void;
}

const WATCH_TARGETS: readonly WatchTarget[] = [
    'dfu',
    'pwned',
    'recovery',
    'normal',
    'secure_rom',
    'fresh_dfu',
];

/**
 * Follows the connection and reports every change until `until` is reached.
 *
 * `fresh_dfu` means a DFU device with a device number that was not there at
 * the start, which is what a new entry by hand looks like: every reset
 * enumerates the device again.
 */
export async function watch(
    until: WatchTarget,
    timeoutSeconds: number,
    hooks: WatchHooks,
    port?: string,
): Promise<WatchResult> {
    if (!WATCH_TARGETS.includes(until)) {
        throw new UsageError(fmt(_('unknown watch target: {target}'), { target: until }));
    }
    if (!(timeoutSeconds >= 1 && timeoutSeconds <= MAX_WAIT_SECONDS)) {
        throw new UsageError(
            fmt(_('watch timeout must be between 1 and {limit} seconds'), { limit: MAX_WAIT_SECONDS }),
        );
    }

    const look = (): readonly AppleDeviceRecord[] =>
        hooks.read().devices.filter((device) => port === undefined || device.usb === port);

    const started = hooks.clock();
    const first = look();
    const known = new Set(first.map((device) => `${device.usb}/${device.number}`));
    let previous = first.map((device) => `${device.usb}/${device.number}/${device.pwned ?? ''}`);
    hooks.onChange?.(first);

    const reached: Record<WatchTarget, (device: AppleDeviceRecord) => boolean> = {
        dfu: (device) => device.state === 'dfu',
        pwned: (device) => device.pwned !== null && device.pwned !== undefined,
        recovery: (device) => device.state === 'recovery',
        normal: (device) => device.state === 'normal',
        secure_rom: (device) => device.state === 'dfu' && device.secure_rom === true,
        fresh_dfu: (device) => device.state === 'dfu' && !known.has(`${device.usb}/${device.number}`),
    };

    for (;;) {
        const devices = look();
        const current = devices.map((device) => `${device.usb}/${device.number}/${device.pwned ?? ''}`);
        if (current.join('|') !== previous.join('|')) {
            previous = current;
            hooks.onChange?.(devices);
        }
        if (devices.some((device) => reached[until](device))) {
            return {
                until,
                reached: true,
                elapsed_seconds: round3(hooks.clock() - started),
                devices,
            };
        }
        if (hooks.clock() - started >= timeoutSeconds) {
            return {
                until,
                reached: false,
                elapsed_seconds: round3(hooks.clock() - started),
                devices,
            };
        }
        // apple.py polls without a pause; a pause keeps the main loop free.
        await hooks.sleep?.(Math.round(POLL_SECONDS * 1000));
    }
}

/** A precondition on the Apple bench is not met. */
export class AppleDeviceError extends BenchError {}

/** Rounds to three decimals, like Python's `round(x, 3)`. */
export function round3(value: number): number {
    return Math.round(value * 1000) / 1000;
}

/** A number as four lower-case hex digits. */
function hex4(value: number): string {
    return value.toString(16).padStart(4, '0');
}

/** A number as three decimal digits, for a usbdevfs path. */
function pad3(value: number): string {
    return String(value).padStart(3, '0');
}

/** The bootrom a record's fields name, for the CLI's plan. */
export function bootromOf(device: AppleDevice): Bootrom | undefined {
    const identity = parseDfuSerial(device.serial);
    return findBootrom({ CPID: identity.cpid, SRTG: identity.srtg });
}
