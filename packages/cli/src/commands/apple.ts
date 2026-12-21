// The Apple commands: the DFU exploits, the boot chain and the openiBoot console.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import { homedir } from 'node:os';

import { createUsb } from '@gjsify/webusb';

import {
    BOOT_STAGES,
    IBSS_DFU,
    OPENIBOOT,
    SHATTER_SHELLCODE,
    SYRINGE_PAYLOADS,
    OIB_DTB_ADDRESS,
    OIB_STUB_ADDRESS,
    OIB_ZIMAGE_ADDRESS,
    OibConsole,
    buildOibEntryStub,
    runBootChain,
    runLimera1nStage,
    runShatter,
    _,
} from '@phone-bench/core';
import type { DfuDevice, Pin } from '@phone-bench/core';

import {
    existingPath,
    fetchBootImages,
    findAppleDevice,
    findOibConsole,
    libraryRoot,
    payloadPaths,
    readPinned,
} from '@phone-bench/host';

import {
    CommandError,
    bootPlan,
    describeDevice,
    exploitForDevice,
    isAppleDfu,
    kexecPlan,
    limera1nPlan,
    readIdentity,
    shatterPlan,
} from '../apple-plan.js';
import type { KexecFiles } from '../apple-plan.js';
import { command, jsonOption } from '../command.js';
import { EXIT } from '../exit.js';
import { deviceJson, formatDevice, formatFetches, formatPlan, formatSteps } from '../report.js';

/** The flags of the commands that write to the device. */
interface GateOptions {
    readonly exploit: boolean;
    readonly dryRun: boolean;
}

/** The exploit that starts the chain, and the chain's own stages. */
const STAGES = ['limera1n', ...BOOT_STAGES] as const;
type Stage = (typeof STAGES)[number];

/** The WebUSB namespace of this machine. */
async function openUsb() {
    const usb = await createUsb();
    if (!usb) throw new CommandError('no WebUSB backend');
    return usb;
}

/** Waits a moment, on the GLib main loop. */
function sleep(milliseconds: number): Promise<void> {
    return new Promise((resolve) => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, milliseconds, () => {
            resolve();
            return false;
        });
    });
}

/** The data directory of the payload library. */
function library(): string {
    const dataHome = GLib.getenv('XDG_DATA_HOME');
    return libraryRoot(dataHome ?? undefined, homedir());
}

/**
 * Reads a payload and refuses anything that does not match its pin.
 *
 * The pin is checked on every load, not only on the fetch: a file that was
 * damaged on disk must never reach the device.
 */
function loadPinned(paths: readonly string[], pin: Pin, what: string): Uint8Array<ArrayBuffer> {
    const path = existingPath(paths);
    if (path === undefined) {
        throw new CommandError(
            `${what} is missing; run 'phone-bench apple-fetch' first (looked in ${paths.join(', ')})`,
        );
    }
    return readPinned(path, pin, what);
}

/**
 * Fetches the payloads into the library.
 *
 * The fetch is the only command that writes to the disk and the only one
 * that talks to the network, and it is read-only with regard to the
 * device: there is no gate for it.
 */
async function runFetch(): Promise<number> {
    const root = library();
    console.log(`library: ${root}`);
    console.log('');
    console.log(formatFetches(await fetchBootImages(root)));
    return EXIT.ok;
}

/**
 * Reads the identity of the attached device.
 *
 * Nothing is sent to the device: the command reads the serial and stops.
 */
async function runStatus(options: { readonly json: boolean }): Promise<number> {
    const usb = await openUsb();
    const devices = (await usb.getDevices()).filter((candidate) => isAppleDfu(candidate));
    if (devices.length === 0) {
        console.log('no Apple DFU or recovery device is attached');
        return EXIT.readOnly;
    }
    if (devices.length > 1) {
        console.log(`${devices.length} Apple devices are attached; unplug the ones you do not want`);
        return EXIT.readOnly;
    }

    const identity = readIdentity(devices[0] as DfuDevice);
    const report = describeDevice(identity);
    if (options.json) {
        console.log(deviceJson(report));
    } else {
        console.log(formatDevice(report));
    }
    return EXIT.ok;
}

/**
 * Runs the bootrom exploit that fits the chip.
 *
 * The exploit is SHAtter for the iPhone 4's chip and limera1n for the chips
 * before it. The gate is `--exploit`: without it the plan is printed and
 * nothing is sent.
 */
async function runPwn(options: GateOptions): Promise<number> {
    const usb = await openUsb();
    const device = await findAppleDevice(usb, '');
    if (device === undefined) {
        console.log('no Apple DFU or recovery device is attached');
        return EXIT.readOnly;
    }
    const identity = readIdentity(device);

    const exploit = exploitForDevice(identity.cpid);
    const plan = exploit.name === 'shatter' ? shatterPlan(identity) : limera1nPlan(identity);
    console.log(formatPlan(plan));

    if (options.dryRun) {
        console.log('');
        console.log('dry run — nothing was sent to the device');
        return EXIT.ok;
    }
    if (!options.exploit) {
        console.log('');
        console.log('read-only run — pass --exploit to run the exploit');
        return EXIT.readOnly;
    }

    // The guards, before a byte goes out.
    if (identity.identity.isPwned) {
        throw new CommandError(
            `the device is already pwned (${identity.identity.pwned}); the exploit needs PLAIN DFU — re-pwn it first`,
        );
    }
    if (device.productId !== 0x1227) {
        throw new CommandError(
            'the device is in recovery mode, where the exploit cannot run; enter DFU mode',
        );
    }
    if (!identity.identity.secureRom) {
        throw new CommandError(
            'this is not SecureROM DFU mode (LLB/iBSS DFU); the exploit starts from plain SecureROM DFU',
        );
    }
    if (!exploit.implemented) {
        throw new CommandError(`the ${exploit.name} exploit is not implemented by the bench`);
    }

    if (exploit.name === 'shatter') {
        const shellcode = loadPinned(
            payloadPaths(library(), 'payloads/shatter', SHATTER_SHELLCODE),
            SHATTER_SHELLCODE,
            'the SHAtter shellcode',
        );
        const steps = await runShatter({ cpid: identity.cpid, ecid: identity.ecid }, shellcode, {
            findDevice: async (ecid: string) => findAppleDevice(usb, ecid),
            sleep,
            onStep: (step) => console.log(`step: ${step.step} -> ${step.result}`),
        });
        console.log('');
        console.log(formatSteps(steps.steps));
        console.log(`the device came back as ${steps.device.serialNumber}`);
        return EXIT.ok;
    }

    // limera1n is a stage of the chain: it needs the syringe payload and
    // it brings the device up in DFU mode.
    //
    // THE PAYLOAD IS SYRINGE'S, NOT IPWNDFU'S. Both files are called
    // "limera1n" and only the sizes tell them apart: syringe's payload
    // is the 576-byte one, ipwndfu's shellcode is the 368-byte one. The
    // chain runs syringe's variant, so it loads syringe's payload.
    const shellcode = loadPinned(
        payloadPaths(library(), 'payloads/syringe', SYRINGE_PAYLOADS.limera1n),
        SYRINGE_PAYLOADS.limera1n,
        "syringe's limera1n payload",
    );
    const outcome = await runLimera1nStage({ cpid: identity.cpid, ecid: identity.ecid }, shellcode, {
        findDevice: async (ecid: string) => findAppleDevice(usb, ecid),
        sleep,
        onStep: (step) => console.log(`step: ${step.step} -> ${step.result}`),
    });
    console.log('');
    console.log(formatSteps(outcome.steps));
    console.log(`the device came back as ${outcome.device.serialNumber}`);
    return EXIT.ok;
}

/**
 * Runs the boot chain.
 *
 * The chain is apple.py's `boot()`: Apple's iBSS DFU image, then syringe's
 * patched iBSS and the iBoot command `go`, then the openiBoot image and
 * the jump. `--stage limera1n` runs the exploit that comes first.
 */
async function runBoot(options: GateOptions & { readonly stage: Stage }): Promise<number> {
    const usb = await openUsb();
    const device = await findAppleDevice(usb, '');
    if (device === undefined) {
        console.log('no Apple DFU or recovery device is attached');
        return EXIT.readOnly;
    }
    const identity = readIdentity(device);

    console.log(formatPlan(bootPlan(identity, options.stage)));

    if (options.dryRun) {
        console.log('');
        console.log('dry run — nothing was sent to the device');
        return EXIT.ok;
    }
    if (!options.exploit) {
        console.log('');
        console.log('read-only run — pass --exploit to run the chain');
        return EXIT.readOnly;
    }

    // The guards, before a byte goes out.
    if (options.stage === 'limera1n') {
        if (identity.identity.isPwned) {
            throw new CommandError(
                `the device is already pwned (${identity.identity.pwned}); the exploit needs PLAIN DFU — re-pwn it first`,
            );
        }
        if (device.productId !== 0x1227) {
            throw new CommandError(
                'the device is in recovery mode, where the exploit cannot run; enter DFU mode',
            );
        }
        if (!identity.identity.secureRom) {
            throw new CommandError(
                'this is not SecureROM DFU mode (LLB/iBSS DFU); the exploit starts from plain SecureROM DFU',
            );
        }
    }
    if (options.stage !== 'ibss_dfu' && identity.cpid !== '8930') {
        throw new CommandError(
            `the boot chain is built for the iPhone 4 (CPID 8930); this chip is CPID:${identity.cpid || '?'}`,
        );
    }

    const ecid = identity.ecid;
    const host = {
        findDevice: async (wanted: string) => findAppleDevice(usb, wanted),
        findConsole: async () => findOibConsole(usb),
        sleep,
        onStep: (step: { step: string; result: string }) =>
            console.log(`step: ${step.step} -> ${step.result}`),
    };

    if (options.stage === 'limera1n') {
        // Syringe's payload, not ipwndfu's shellcode — see the note at
        // the other limera1n site.
        const shellcode = loadPinned(
            payloadPaths(library(), 'payloads/syringe', SYRINGE_PAYLOADS.limera1n),
            SYRINGE_PAYLOADS.limera1n,
            "syringe's limera1n payload",
        );
        const outcome = await runLimera1nStage({ cpid: identity.cpid, ecid }, shellcode, host);
        console.log('');
        console.log(formatSteps(outcome.steps));
        console.log(`the device came back as ${outcome.device.serialNumber}`);
        console.log('next: --stage ibss_dfu');
        return EXIT.ok;
    }

    const images = {
        ibssDfu: loadPinned(payloadPaths(library(), 'images', IBSS_DFU), IBSS_DFU, "Apple's iBSS DFU image"),
        ibss: loadPinned(
            payloadPaths(library(), 'payloads/syringe', SYRINGE_PAYLOADS.ibss),
            SYRINGE_PAYLOADS.ibss,
            "syringe's iBSS",
        ),
        payload: loadPinned(
            payloadPaths(library(), 'payloads/openiboot-prebuilt', OPENIBOOT),
            OPENIBOOT,
            'the openiBoot image',
        ),
    };

    const outcome = await runBootChain({ cpid: identity.cpid, ecid }, images, host, options.stage);
    console.log('');
    console.log(formatSteps(outcome.steps));

    // The console comes up a moment after the jump, and it comes up as a
    // DIFFERENT USB device (0525:1280). apple.py's `boot()` waits for the
    // device to come back and reports its state; asking once would report
    // "not yet" for a chain that worked.
    if (options.stage === 'payload') {
        console.log('');
        console.log(await waitForConsole(usb));
    } else {
        console.log(`the device came back as ${outcome.device.serialNumber}`);
    }
    return EXIT.ok;
}

/**
 * Waits for the openiBoot console to come up.
 *
 * The jump to openiBoot ends the DFU device and starts a new one, and the
 * new one needs a moment to enumerate. The answer is the console's
 * appearance, and its absence is a fact worth reporting: the chain ran,
 * but the console did not come up.
 */
async function waitForConsole(usb: { getDevices(): Promise<DfuDevice[]> }): Promise<string> {
    const deadline = Date.now() + 10_000;
    for (;;) {
        const console_ = await findOibConsole(usb);
        if (console_ !== undefined) {
            return 'the device reports 0525:1280 — the openiBoot console';
        }
        if (Date.now() >= deadline) {
            return 'the device is NOT 0525:1280 yet; the openiBoot console did not come up within 10 seconds';
        }
        await sleep(250);
    }
}

/**
 * Uploads a kernel and a device tree over the openiBoot console.
 *
 * The console is the way to a Linux kernel: the zImage goes to 0x04000000,
 * the device tree to 0x0f000000 and the entry stub to 0x0d000000, and then
 * the console is told to jump to the stub.
 *
 * The jump ends the console: the device stops answering, because the
 * kernel owns the hardware now.
 */
async function runKexec(options: GateOptions & KexecFiles): Promise<number> {
    const usb = await openUsb();
    const console_ = await findOibConsole(usb);
    if (console_ === undefined) {
        console.log('no openiBoot console is attached (0525:1280)');
        console.log(
            'the device has to be in openiBoot first: phone-bench apple-boot --stage payload --exploit',
        );
        return EXIT.readOnly;
    }

    console.log(formatPlan(kexecPlan(options)));

    if (options.dryRun) {
        console.log('');
        console.log('dry run — nothing was sent to the device');
        return EXIT.ok;
    }
    if (!options.exploit) {
        console.log('');
        console.log('read-only run — pass --exploit to upload and jump');
        return EXIT.readOnly;
    }

    const zimage = readFile(options.zimage);
    const dtb = options.dtb !== undefined ? readFile(options.dtb) : undefined;
    const stub = options.stub !== undefined ? readFile(options.stub) : buildOibEntryStub();

    const oib = new OibConsole(console_ as DfuDevice, {
        onStep: (step) => console.log(`step: ${step.step} -> ${step.result}`),
    });
    await oib.open();
    try {
        // apple.py's `oib()`: the device tree, the kernel and the entry
        // stub, in that order, with a drain before the first file and
        // after every one.
        const output = await oib.upload([
            ...(dtb !== undefined ? [{ data: dtb, address: OIB_DTB_ADDRESS }] : []),
            { data: zimage, address: OIB_ZIMAGE_ADDRESS },
            { data: stub, address: OIB_STUB_ADDRESS },
        ]);
        if (output !== '') {
            console.log('');
            console.log(output.trimEnd());
        }
        await oib.jump(OIB_STUB_ADDRESS);
    } finally {
        await oib.close();
    }
    console.log('');
    console.log('the kernel was started; the console is gone');
    return EXIT.ok;
}

/**
 * Reads a file into memory.
 *
 * The file is read as bytes: the stub is machine code and the images are
 * binaries, and nothing here is text.
 */
function readFile(path: string): Uint8Array<ArrayBuffer> {
    const file = Gio.File.new_for_path(path);
    if (!file.query_exists(null)) {
        throw new CommandError(`the file ${path} does not exist`);
    }
    const [, bytes] = file.load_contents(null);
    // The copy is what makes the type concrete: `Gio` hands out a
    // `Uint8Array` over a `SharedArrayBuffer`-shaped buffer, and the
    // WebUSB API wants an `ArrayBuffer`-backed one.
    return Uint8Array.from(bytes as Uint8Array);
}

const gateOptions = {
    exploit: { type: 'boolean', default: false, describe: _('allow a run that writes to the device') },
    'dry-run': { type: 'boolean', default: false, describe: _('print the plan and stop') },
} as const;

export const appleCommands = [
    command({
        name: 'apple-status',
        describe: _('read the identity of the attached device; nothing is sent'),
        options: { json: jsonOption() },
        run: runStatus,
    }),
    command({
        name: 'apple-pwn',
        describe: _('run the bootrom exploit that fits the chip'),
        options: gateOptions,
        run: runPwn,
    }),
    command({
        name: 'apple-boot',
        describe: _('run the boot chain, up to a stage'),
        options: {
            ...gateOptions,
            stage: { choices: STAGES, default: 'limera1n' as Stage, describe: _('the stage to run') },
        },
        run: runBoot,
    }),
    command({ name: 'apple-fetch', describe: _('fetch the payloads into the library'), run: runFetch }),
    command({
        name: 'apple-kexec',
        describe: _('upload a kernel and a device tree over the openiBoot console'),
        options: {
            ...gateOptions,
            zimage: { type: 'string', demandOption: true, describe: _('the kernel image') },
            dtb: { type: 'string', describe: _('the device tree') },
            stub: { type: 'string', describe: _('the entry stub (default: built in)') },
        },
        run: runKexec,
    }),
];
