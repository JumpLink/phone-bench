// The commands: what each one does.
//
// WHY THE GATE. Running a bootrom exploit runs code on the phone, and the
// bench never does that by accident: `apple-pwn` and `apple-boot` need
// `--exploit`, and a run without it prints the plan and stops. The plan is
// printed either way — a person who asked for the exploit sees exactly
// what is about to happen.
//
// WHY THE DRY RUN. `--dry-run` prints the plan and stops even when the
// gate is open. It is the way to check a command without a device.
//
// THE DEVICE, ONCE. The status command reads the identity of the device
// and prints it. The exploit commands need the same identity — the chip id
// decides which exploit fits, and the ECID is how the device is found
// again after a reset — so it is read once and handed on.

import {
    APPLE_VENDOR_ID,
    DFU_PRODUCT_ID,
    IBSS_DFU,
    IPHONE4_CPID,
    OPENIBOOT,
    RECOVERY_PRODUCT_ID,
    SHATTER_SHELLCODE,
    SYRINGE_PAYLOADS,
    exploitFor,
    findBootrom,
    parseDfuSerial,
} from '@phone-bench/core';
import { BenchError } from '@phone-bench/core';
import type { DfuDevice } from '@phone-bench/core';

import type { DeviceReport } from './report.js';

/** The error a command raises when the device is not what it must be. */
export class CommandError extends BenchError {
    override readonly exitCode = 2;
}

/** The identity of a device, as the commands need it. */
export interface DeviceIdentity {
    /** The device itself. */
    readonly device: DfuDevice;
    /** The chip id, e.g. `8930`. */
    readonly cpid: string;
    /** The ECID, when the device reports one. */
    readonly ecid: string;
    /** The identity, parsed out of the serial. */
    readonly identity: ReturnType<typeof parseDfuSerial>;
}

/**
 * Reads the identity of a device.
 *
 * The serial is the device's own account of itself, and it is the only
 * place the chip id and the ECID come from.
 */
export function readIdentity(device: DfuDevice): DeviceIdentity {
    const identity = parseDfuSerial(device.serialNumber);
    if (identity.cpid === '') {
        throw new CommandError(
            `the device at ${usbId(device)} reports no chip id; it is not in a DFU mode this bench knows`,
        );
    }
    return {
        device,
        cpid: identity.cpid,
        ecid: identity.ecid ?? '',
        identity,
    };
}

/** The USB id of a device, e.g. `05ac:1227`. */
export function usbId(device: DfuDevice): string {
    const hex = (value: number): string => value.toString(16).padStart(4, '0');
    return `${hex(device.vendorId)}:${hex(device.productId)}`;
}

/**
 * The report of a device, as the bench prints it.
 *
 * The SecureROM build is read out of the build tag, because the chip id
 * alone does not tell SecureROM from LLB: both report `8930`.
 */
export function describeDevice(identity: DeviceIdentity): DeviceReport {
    const fields: Record<string, string | undefined> = {
        CPID: identity.identity.cpid,
        SRTG: identity.identity.srtg,
    };
    const bootrom = findBootrom(fields);
    const exploit = exploitFor(identity.identity.cpid);
    return {
        usbId: usbId(identity.device),
        serial: identity.device.serialNumber,
        cpid: identity.identity.cpid,
        ...(identity.identity.soc !== undefined ? { soc: identity.identity.soc } : {}),
        ...(identity.identity.ecid !== undefined ? { ecid: identity.identity.ecid } : {}),
        ...(bootrom !== undefined ? { bootrom: `iBoot-${bootrom.version}` } : {}),
        ...(identity.identity.srtg !== undefined ? { build: identity.identity.srtg } : {}),
        ...(identity.identity.pwned !== undefined ? { pwned: identity.identity.pwned } : {}),
        exploits: exploit !== undefined ? [exploit.name] : [],
        secureRom: bootrom !== undefined,
    };
}

/**
 * Which exploit fits a chip — and whether the bench runs it.
 *
 * The bench runs SHAtter for the iPhone 4 and limera1n for the chips
 * before it; checkm8 is reported but not run.
 */
export function exploitForDevice(cpid: string): { name: string; implemented: boolean } {
    const exploit = exploitFor(cpid);
    if (exploit === undefined) {
        throw new CommandError(`no known bootrom exploit fits the chip CPID:${cpid}`);
    }
    return exploit;
}

/**
 * The plan of the exploit run: what would happen.
 *
 * The plan names the exploit and the shellcode it would send, so a person
 * sees what the gate is holding back.
 */
export function shatterPlan(identity: DeviceIdentity): string[] {
    return [
        `device      ${usbId(identity.device)} (CPID:${identity.cpid})`,
        `exploit     SHAtter (the chip CPID:${IPHONE4_CPID} is the iPhone 4's)`,
        `shellcode   ${SHATTER_SHELLCODE.fileName} (${SHATTER_SHELLCODE.bytes} bytes)`,
        'effect      the SecureROM runs the shellcode; the device comes back as DFU mode',
    ];
}

/**
 * The plan of the limera1n run.
 *
 * The chain follows the exploit: Apple's iBSS image, then syringe's
 * patched iBSS, then the openiBoot image.
 */
export function limera1nPlan(identity: DeviceIdentity): string[] {
    return [
        `device      ${usbId(identity.device)} (CPID:${identity.cpid})`,
        'exploit     limera1n',
        // Syringe's payload, not ipwndfu's shellcode: the chain runs
        // greenpois0n's variant of the exploit.
        `payload     ${SYRINGE_PAYLOADS.limera1n.fileName} (${SYRINGE_PAYLOADS.limera1n.bytes} bytes)`,
        "then        Apple's iBSS DFU image",
        'then        syringe\'s patched iBSS and the iBoot command "go"',
        `then        openiBoot (${OPENIBOOT.bytes} bytes) at 0x41000000`,
        'effect      the device comes back as the openiBoot console (0525:1280)',
    ];
}

/**
 * The plan of the boot chain at a stage.
 *
 * The stage names what is sent, and the plan says the stage, because
 * `--stage ibss` runs two stages.
 */
export function bootPlan(identity: DeviceIdentity, stage: string): string[] {
    const base = [`device      ${usbId(identity.device)} (CPID:${identity.cpid})`];
    switch (stage) {
        case 'limera1n':
            return [...base, ...limera1nPlan(identity).slice(1)];
        case 'ibss_dfu':
            return [...base, `image       Apple's iBSS DFU image (${IBSS_DFU.bytes} bytes)`];
        case 'ibss':
            return [
                ...base,
                `image       Apple's iBSS DFU image (${IBSS_DFU.bytes} bytes)`,
                `image       syringe's patched iBSS (${SYRINGE_PAYLOADS.ibss.bytes} bytes)`,
                'command     the iBoot command "go"',
            ];
        case 'payload':
            return [
                ...base,
                `image       openiBoot (${OPENIBOOT.bytes} bytes) at 0x41000000`,
                'command     the iBoot command "go jump 0x41000000"',
                'effect      the device comes back as the openiBoot console (0525:1280)',
            ];
        default:
            return [...base, `stage       ${stage}`];
    }
}

/** The files a kexec run uploads. */
export interface KexecFiles {
    readonly zimage: string;
    readonly dtb?: string;
    readonly stub?: string;
}

/**
 * The plan of the kexec run: what would go to the console.
 *
 * The three files go to three fixed addresses, and the stub that goes with
 * them sets the registers the Linux kernel wants.
 */
export function kexecPlan(options: KexecFiles): string[] {
    return [
        `zimage      ${options.zimage} at 0x04000000`,
        `dtb         ${options.dtb ?? '(none)'} at 0x0f000000`,
        `stub        ${options.stub ?? '(built-in, 20 bytes)'} at 0x0d000000`,
        'command     the openiBoot command "go 0x0d000000"',
        'effect      the kernel runs; the console is gone afterwards',
    ];
}

/**
 * Whether a device is one of Apple's DFU or recovery modes.
 *
 * The openiBoot console is not one of them: it is the END of a chain, and
 * a stale one must not be mistaken for the device a chain starts on.
 */
export function isAppleDfu(device: DfuDevice): boolean {
    return (
        device.vendorId === APPLE_VENDOR_ID &&
        (device.productId === DFU_PRODUCT_ID || device.productId === RECOVERY_PRODUCT_ID)
    );
}
