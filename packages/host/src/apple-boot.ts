// The boot command: pick the device the chain continues on, refuse the
// states the chain cannot start from, and run the stages.
//
// The stages themselves are @phone-bench/core's `runBootChain`; this module
// is the selection and the guards apple.py's `boot()` does before it.

import { createUsb } from '@gjsify/webusb';

import {
    AppleDfuError,
    BOOTROMS,
    IBSS_DFU,
    OPENIBOOT,
    SYRINGE_PAYLOADS,
    _,
    appleDeviceState,
    fmt,
    parseDfuSerial,
    pwnedExploit,
    runBootChain,
    selectDfu,
} from '@phone-bench/core';
import type { BootStage, DfuDevice, Pin } from '@phone-bench/core';
import type { UsbNamespace } from './usb.js';

import { discover } from './apple-devices.js';
import { existingPath, readPinned } from './files.js';
import { libraryRoot, payloadPaths } from './library.js';
import { mainLoopSleep } from './apple-pwn.js';
import { homedir } from 'node:os';
import { readFileSync } from 'node:fs';
import GLib from 'gi://GLib';

/** What a boot run can be told. */
export interface BootOptions {
    readonly port?: string;
    readonly ecid?: string;
    readonly stage?: 'auto' | 'ibss_dfu' | 'ibss' | 'payload';
    readonly payload?: string;
}

/** The hooks the run takes; the defaults are the machine's. */
export interface BootHooks {
    readonly discoverDevices?: typeof discover;
    readonly usb?: UsbNamespace;
    readonly sleep?: (milliseconds: number) => Promise<void>;
    readonly loadPinned?: (kind: Parameters<typeof payloadPaths>[1], pin: Pin, what: string) => Uint8Array;
}

/** What a boot run did. */
export interface BootRecord {
    readonly steps: readonly { step: string; result: string; bytes?: number }[];
    readonly usb: string;
    readonly state: string;
}

/** The library root of this machine. */
function root(): string {
    return libraryRoot(GLib.getenv('XDG_DATA_HOME') ?? undefined, homedir());
}

/** The default pinned loader. */
function loadPinned(kind: Parameters<typeof payloadPaths>[1], pin: Pin, what: string): Uint8Array {
    const path = existingPath(payloadPaths(root(), kind, pin));
    if (path === undefined) {
        throw new AppleDfuError(fmt(_("{what} is missing; run 'phone-bench apple-fetch' first"), { what }));
    }
    return readPinned(path, pin, what);
}

/** Opens the WebUSB namespace. */
async function openUsb(): Promise<UsbNamespace> {
    const usb = await createUsb();
    if (!usb) throw new AppleDfuError('no WebUSB backend');
    return usb as unknown as UsbNamespace;
}

/**
 * Loads iBSS and openiBoot over pwned DFU or recovery mode.
 *
 * Stage `auto` starts at the beginning, like apple.py (`ibss_dfu`). A device
 * in plain recovery mode cannot start there, and a chip that is not the
 * iPhone 4 cannot run the later stages: both are refused before a byte goes
 * out.
 */
export async function boot(options: BootOptions = {}, hooks: BootHooks = {}): Promise<BootRecord> {
    const discoverDevices = hooks.discoverDevices ?? discover;
    const sleep = hooks.sleep ?? mainLoopSleep;
    const load = hooks.loadPinned ?? loadPinned;
    const device = selectDfu(discoverDevices(), { port: options.port, ecid: options.ecid });
    const fields = parseDfuSerial(device.serial);
    const full = options.stage === undefined || options.stage === 'auto';
    const stage: BootStage = full ? 'ibss' : (options.stage as BootStage);

    const bootrom = BOOTROMS.find(
        (candidate) =>
            candidate.cpid === fields.cpid && (fields.srtg ?? '').endsWith(`iBoot-${candidate.version}`),
    );
    if (
        appleDeviceState(device) === 'dfu' &&
        bootrom !== undefined &&
        pwnedExploit(device.serial) === undefined
    ) {
        throw new AppleDfuError(
            _("the device is in DFU mode but not pwned; run 'phone-bench apple-pwn' first"),
        );
    }
    if (appleDeviceState(device) === 'recovery' && (full || stage === 'ibss_dfu')) {
        throw new AppleDfuError(
            _(
                "the device is in recovery mode, where the chain cannot continue; enter DFU mode and run 'phone-bench apple-pwn' first",
            ),
        );
    }
    if (stage !== 'ibss_dfu' && fields.cpid !== '8930') {
        throw new AppleDfuError(
            fmt(_('the boot chain is built for the iPhone 4 (CPID 8930); this device reports CPID:{cpid}'), {
                cpid: fields.cpid || '?',
            }),
        );
    }

    // Only what the stages run is loaded: an early stage does not need the
    // payload of a later one. The automatic run goes all the way to openiBoot.
    const empty = new Uint8Array(0) as Uint8Array<ArrayBuffer>;
    const images = {
        ibssDfu:
            stage === 'ibss_dfu' || stage === 'ibss'
                ? (load('images', IBSS_DFU, "Apple's iBSS DFU image") as Uint8Array<ArrayBuffer>)
                : empty,
        ibss:
            stage === 'ibss'
                ? (load(
                      'payloads/syringe',
                      SYRINGE_PAYLOADS.ibss,
                      "syringe's iBSS",
                  ) as Uint8Array<ArrayBuffer>)
                : empty,
        payload:
            full || stage === 'payload'
                ? ((options.payload !== undefined
                      ? new Uint8Array(readFileSync(options.payload))
                      : load(
                            'payloads/openiboot-prebuilt',
                            OPENIBOOT,
                            'the openiBoot image',
                        )) as Uint8Array<ArrayBuffer>)
                : empty,
    };

    const usb = hooks.usb ?? (await openUsb());
    const host = {
        findDevice: async (wanted: string): Promise<DfuDevice | undefined> => {
            const found = (await usb.getDevices()).filter(
                (candidate) =>
                    candidate.vendorId === 0x05ac &&
                    (candidate.productId === 0x1227 || candidate.productId === 0x1281),
            );
            if (wanted === '') return found[0];
            return found.find(
                (candidate) =>
                    (parseDfuSerial(candidate.serialNumber).ecid ?? '').toLowerCase() ===
                    wanted.toLowerCase(),
            );
        },
        sleep,
        onStep: () => {},
    };
    const target = { cpid: fields.cpid, ecid: fields.ecid ?? '' };
    const outcome = await runBootChain(target, images, host, stage);
    const steps = [...outcome.steps];
    if (full) {
        const payloadOutcome = await runBootChain(target, images, host, 'payload');
        steps.push(...payloadOutcome.steps);
    }
    return { steps, usb: device.sysfsName, state: appleDeviceState(device) };
}
