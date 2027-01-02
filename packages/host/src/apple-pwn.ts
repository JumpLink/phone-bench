// SENSITIVE: USB/bootrom-exploit sequence — delegate edits to a non-Claude subsession; do not read inline. See AGENTS.md.
// The pwn run: pick a DFU device, run the exploit that fits its chip, and
// prove the device came back pwned.
//
// This is apple.py's `pwn()`. The three request sequences live in the core
// (SHAtter, syringe's limera1n, ipwndfu's limera1n); this module is the part
// around them: the USB device to work on, the device lease, the run log and
// the checks before a byte goes out.
//
// WHY SYSFS FIRST. The port path (`--port`) and the wait for DFU mode come
// from sysfs, exactly like apple.py. The device is then matched to its
// WebUSB handle by its ECID, because that is the identity both sides carry.

import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import GLib from 'gi://GLib';

import { createUsb } from '@gjsify/webusb';

import {
    AppleDfuError,
    BOOTROMS,
    IPHONE4_BOOTROM,
    LIMERA1N_SHELLCODE,
    PWNED_MARKS,
    SHATTER_SHELLCODE,
    SYRINGE_PAYLOADS,
    UsageError,
    _,
    buildPayload,
    buildShatterPayload,
    buildSyringeChunks,
    exploitFor,
    findBootrom,
    fmt,
    parseDfuSerial,
    pwnedExploit,
    runLimera1nPwn,
    runLimera1nStage,
    runShatter,
    selectDfu,
    sha256Hex,
    waitForDfu,
} from '@phone-bench/core';
import type { AppleDevice, DfuDevice, PwnStep } from '@phone-bench/core';
import type { UsbNamespace } from './usb.js';

import { discover } from './apple-devices.js';
import { existingPath, readPinned } from './files.js';
import { deviceLease } from './lease.js';
import { libraryRoot, payloadPaths } from './library.js';
import { cacheDir } from './private-files.js';

/** What a pwn run can be told. */
export interface PwnOptions {
    readonly port?: string;
    readonly ecid?: string;
    readonly exploit?: string;
    readonly waitSeconds?: number;
    readonly shellcodeFile?: string;
    readonly dryRun?: boolean;
}

/** The hooks the run takes; the defaults are the machine's. */
export interface PwnHooks {
    readonly discoverDevices?: () => AppleDevice[];
    readonly usb?: UsbNamespace;
    readonly sleep?: (milliseconds: number) => Promise<void>;
    readonly openable?: (device: DfuDevice) => Promise<boolean>;
    readonly loadShellcode?: (file: string | undefined, exploit: string) => Uint8Array;
    readonly writeLog?: (record: Record<string, unknown>) => void;
    readonly dataDir?: string;
}

/** The pwn record, as apple.py returns it. */
export interface PwnRecord {
    readonly wait?: unknown;
    readonly steps?: readonly PwnStep[];
    readonly pwned?: string;
    readonly already?: boolean;
    readonly usb?: string;
    readonly exploit?: string;
    readonly dry_run?: boolean;
    readonly bootrom?: string;
    readonly payload_bytes?: number;
    readonly payload_sha256?: string;
    readonly error?: string;
}

/** The default sleep, on the GLib main loop. */
export function mainLoopSleep(milliseconds: number): Promise<void> {
    return new Promise((resolve) => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, milliseconds, () => {
            resolve();
            return false;
        });
    });
}

/** The library root for this machine. */
function root(dataDir?: string): string {
    return dataDir ?? libraryRoot(GLib.getenv('XDG_DATA_HOME') ?? undefined, homedir());
}

/** Reads a shellcode from the managed library, refusing anything off its pin. */
function loadShellcode(file: string | undefined, exploit: string, dataDir?: string): Uint8Array {
    const pin = exploit === 'shatter' ? SHATTER_SHELLCODE : LIMERA1N_SHELLCODE;
    const kind = exploit === 'shatter' ? 'payloads/shatter' : 'payloads/limera1n';
    const path = file ?? existingPath(payloadPaths(root(dataDir), kind, pin));
    if (path === undefined) {
        throw new AppleDfuError(
            fmt(_("the {exploit} shellcode is missing; run 'phone-bench apple-fetch' first"), { exploit }),
        );
    }
    return readPinned(path, pin, `${exploit} shellcode`);
}

/** Writes the last attempt next to the other bench logs, whatever its outcome. */
function writeRunLog(record: Record<string, unknown>): void {
    try {
        const target = join(cacheDir(), 'apple', 'last-pwn.json');
        mkdirSync(join(target, '..'), { recursive: true });
        writeFileSync(target, `${JSON.stringify(record, null, 2)}\n`);
    } catch {
        // The log is a courtesy; the run's own answer is what matters.
    }
}

/** The exploit a chip gets by default. */
function defaultExploit(cpid: string): string {
    const chosen = exploitFor(cpid);
    if (chosen === undefined) {
        throw new AppleDfuError(fmt(_('no known bootrom exploit fits the chip CPID:{cpid}'), { cpid }));
    }
    return chosen.name;
}

/** The payload of a dry run: the exploit's download, without USB. */
function dryRunPayload(
    chosen: string,
    cpid: string,
    srtg: string | undefined,
    shellcodeFile: string | undefined,
    hooks: PwnHooks,
): { payload: Uint8Array; bootrom: string } {
    const load = hooks.loadShellcode ?? ((file, exploit) => loadShellcode(file, exploit, hooks.dataDir));
    if (chosen === 'limera1n-syringe') {
        const pin = SYRINGE_PAYLOADS.limera1n;
        const path = existingPath(payloadPaths(root(hooks.dataDir), 'payloads/syringe', pin));
        const shellcode =
            path === undefined ? undefined : readPinned(path, pin, "syringe's limera1n payload");
        if (shellcode === undefined) {
            throw new AppleDfuError(
                _("syringe's limera1n payload is missing; run 'phone-bench apple-fetch' first"),
            );
        }
        return {
            payload: concat(buildSyringeChunks(shellcode, cpid)),
            bootrom: (findBootrom({ CPID: cpid, SRTG: srtg }) ?? IPHONE4_BOOTROM).version,
        };
    }
    const shellcode = load(shellcodeFile, chosen);
    if (chosen === 'shatter') {
        return { payload: buildShatterPayload(shellcode), bootrom: IPHONE4_BOOTROM.version };
    }
    const bootrom = findBootrom({ CPID: cpid, SRTG: srtg }) ?? BOOTROMS[0] ?? IPHONE4_BOOTROM;
    return { payload: buildPayload(shellcode, bootrom), bootrom: bootrom.version };
}

/** Runs a bootrom exploit on one Apple DFU device. */
export async function pwn(options: PwnOptions = {}, hooks: PwnHooks = {}): Promise<PwnRecord> {
    const discoverDevices = hooks.discoverDevices ?? (() => discover());
    const sleep = hooks.sleep ?? mainLoopSleep;

    if (options.dryRun === true) {
        const dfu = discoverDevices().filter((device) => device.product === '1227');
        const fields = dfu.length === 1 ? parseDfuSerial((dfu[0] as AppleDevice).serial) : undefined;
        const cpid = fields?.cpid ?? IPHONE4_BOOTROM.cpid;
        const chosen = options.exploit ?? defaultExploit(cpid);
        if (!(chosen in PWNED_MARKS)) {
            throw new UsageError(fmt(_('unknown bootrom exploit: {exploit}'), { exploit: chosen }));
        }
        const { payload, bootrom } = dryRunPayload(chosen, cpid, fields?.srtg, options.shellcodeFile, hooks);
        return {
            dry_run: true,
            exploit: chosen,
            bootrom,
            payload_bytes: payload.length,
            payload_sha256: sha256Hex(payload),
        };
    }

    let wait: unknown = null;
    let device: AppleDevice;
    if (options.waitSeconds !== undefined && options.waitSeconds > 0) {
        const result = await waitForDfu(
            options.waitSeconds,
            {
                discover: discoverDevices,
                clock: () => Date.now() / 1000,
                sleep: (seconds) => sleep(seconds * 1000),
            },
            { port: options.port, ecid: options.ecid },
        );
        device = result.device;
        wait = result.wait;
    } else {
        device = selectDfu(discoverDevices(), { port: options.port, ecid: options.ecid });
    }

    const fields = parseDfuSerial(device.serial);
    const ecid = (fields.ecid ?? '').toLowerCase() || device.sysfsName.replaceAll('.', '_');
    const usb = hooks.usb ?? (await openUsb());
    const findDevice = async (wanted: string): Promise<DfuDevice | undefined> => {
        const candidates = (await usb.getDevices()).filter(
            (candidate) =>
                candidate.vendorId === 0x05ac &&
                (candidate.productId === 0x1227 || candidate.productId === 0x1281),
        );
        const lower = wanted.toLowerCase();
        return candidates.find((candidate) => {
            const identity = parseDfuSerial(candidate.serialNumber);
            return (identity.ecid ?? '').toLowerCase() === lower;
        });
    };

    const steps: PwnStep[] = [];
    const record: Record<string, unknown> = { wait, steps };
    const log = hooks.writeLog ?? writeRunLog;

    try {
        const lease = deviceLease(`apple-dfu-${ecid}`, 'apple-bootrom-exploit');
        try {
            const found = await findDevice(ecid);
            if (found === undefined) {
                throw new AppleDfuError(
                    _(
                        "no Apple device in DFU mode found; run 'phone-bench apple-dfu-enter' and follow its steps",
                    ),
                );
            }
            const already = pwnedExploit(found.serialNumber);
            if (already !== undefined) {
                record['pwned'] = already;
                record['already'] = true;
                log(record);
                return record as PwnRecord;
            }

            const bootrom = findBootrom({ CPID: fields.cpid, SRTG: fields.srtg });
            if (bootrom === undefined) {
                if (BOOTROMS.some((candidate) => candidate.cpid === fields.cpid)) {
                    throw new AppleDfuError(
                        _(
                            'the chip is compatible, but this is not SecureROM DFU mode (LLB/iBSS DFU); reconnect the device in DFU mode',
                        ),
                    );
                }
                throw new AppleDfuError(
                    fmt(_('limera1n is for S5L8920, S5L8922 and S5L8930 devices; this chip is CPID:{cpid}'), {
                        cpid: fields.cpid || '?',
                    }),
                );
            }
            const exploit = options.exploit ?? defaultExploit(fields.cpid);
            if (!(exploit in PWNED_MARKS)) {
                throw new UsageError(fmt(_('unknown bootrom exploit: {exploit}'), { exploit }));
            }
            const host = {
                findDevice,
                openable: hooks.openable,
                sleep,
                onStep: (step: PwnStep) => steps.push(step),
            };

            let serial: string;
            if (exploit === 'shatter') {
                const shellcode = (
                    hooks.loadShellcode ?? ((file, name) => loadShellcode(file, name, hooks.dataDir))
                )(options.shellcodeFile, 'shatter');
                const outcome = await runShatter({ cpid: fields.cpid, ecid }, shellcode, host);
                steps.push(...outcome.steps);
                serial = outcome.device.serialNumber;
            } else if (exploit === 'limera1n-syringe') {
                const pin = SYRINGE_PAYLOADS.limera1n;
                const path = existingPath(payloadPaths(root(hooks.dataDir), 'payloads/syringe', pin));
                const shellcode =
                    path === undefined ? undefined : readPinned(path, pin, "syringe's limera1n payload");
                if (shellcode === undefined)
                    throw new AppleDfuError(_("syringe's limera1n payload is missing"));
                const outcome = await runLimera1nStage({ cpid: fields.cpid, ecid }, shellcode, host);
                steps.push(...outcome.steps);
                serial = outcome.device.serialNumber;
            } else {
                const shellcode = (
                    hooks.loadShellcode ?? ((file, name) => loadShellcode(file, name, hooks.dataDir))
                )(options.shellcodeFile, 'limera1n');
                const outcome = await runLimera1nPwn({ ecid, bootrom }, shellcode, host);
                steps.push(...outcome.steps);
                serial = outcome.device.serialNumber;
            }

            record['usb'] = device.sysfsName;
            record['exploit'] = exploit;
            const pwned = pwnedExploit(serial);
            const expected = PWNED_MARKS[exploit];
            if (pwned !== expected) {
                throw new AppleDfuError(
                    fmt(
                        _(
                            'the device did not report pwned DFU mode; retry, the exploit is not reliable ({steps})',
                        ),
                        {
                            steps: JSON.stringify(steps),
                        },
                    ),
                );
            }
            record['pwned'] = pwned;
        } finally {
            lease.release();
        }
    } catch (error) {
        record['error'] = (error as { message?: string }).message ?? String(error);
        log(record);
        throw error;
    }
    log(record);
    return record as PwnRecord;
}

/** The WebUSB namespace of this machine. */
async function openUsb(): Promise<UsbNamespace> {
    const usb = await createUsb();
    if (!usb) throw new AppleDfuError('no WebUSB backend');
    return usb as unknown as UsbNamespace;
}

/** Joins byte chunks. */
function concat(chunks: readonly Uint8Array[]): Uint8Array {
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const joined = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
        joined.set(chunk, at);
        at += chunk.length;
    }
    return joined;
}
