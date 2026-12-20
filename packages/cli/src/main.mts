// phone-bench: the command line.
//
// THE COMMANDS.
//
//   apple-status   read the identity of the attached device; nothing is sent
//   apple-pwn      run the bootrom exploit that fits the chip
//   apple-boot     run the boot chain, up to a stage
//   apple-fetch    fetch the payloads into the library
//   apple-kexec    upload a kernel and a device tree over the openiBoot console
//
// THE GATE. `apple-pwn`, `apple-boot` and `apple-kexec` write to the
// device: they run code on the phone. They need `--exploit`, and without
// it they print the plan and stop with the exit code 1.
//
// THE EXIT CODES.
//
//   0  the run did what it was asked to do
//   1  the run was read-only: the plan was printed, nothing was sent
//   2  the run was refused: a guard said no
//
// WHY THE PLAN IS ALWAYS PRINTED. A person who asks for the exploit sees
// exactly what is about to happen, and a person who does not ask for it
// sees the same plan and the reason it stopped.

import { createUsb } from '@gjsify/webusb';

import {
    IBSS_DFU,
    OPENIBOOT,
    SHATTER_SHELLCODE,
    SYRINGE_PAYLOADS,
} from '@phone-bench/core';
import type { DfuDevice, Pin } from '@phone-bench/core';
import { OibConsole } from '@phone-bench/core';
import {
    buildOibEntryStub,
    OIB_DTB_ADDRESS,
    OIB_STUB_ADDRESS,
    OIB_ZIMAGE_ADDRESS,
} from '@phone-bench/core';

import {
    existingPath,
    fetchBootImages,
    findAppleDevice,
    findOibConsole,
    libraryRoot,
    payloadPaths,
    readPinned,
} from '@phone-bench/host';
import type { PayloadKind } from '@phone-bench/host';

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
    usbId,
} from './commands.js';
import { EXIT, UsageError, parseOptions } from './options.js';
import { runXiaomi } from './xiaomi.js';
import type { Options } from './options.js';
import { deviceJson, formatDevice, formatFetches, formatPlan, formatSteps } from './report.js';

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import { homedir } from 'node:os';

/**
 * Ends the run with an exit code.
 *
 * GJS has no `process.exit`, and an exception would print a stack trace
 * for a run that ended the way it was supposed to. `quit()` ends the main
 * loop with the code, which is what a shell script wants to see.
 */
function quit(code: number): never {
    imports.system.exit(code);
    throw new Error('the process did not exit');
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

/** The paths a payload may live at. */
function pathsFor(kind: PayloadKind, pin: Pin): string[] {
    return payloadPaths(library(), kind, pin);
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
 * Refuses a run.
 *
 * A refused run is not a crash: it ends with the exit code 2, so a shell
 * script can tell it apart from a run that did something.
 */
function refuse(reason: string): never {
    print('');
    print(`refused: ${reason}`);
    quit(EXIT.refused);
}

// The command line.

let options: Options;
try {
    options = parseOptions(ARGV as string[]);
} catch (error) {
    if (error instanceof UsageError) {
        print(`error: ${error.message}`);
        print('');
        print(usage());
        quit(EXIT.refused);
    }
    throw error;
}

/** The help text. */
function usage(): string {
    return [
        'phone-bench — devices on the bench, driven over the WebUSB API',
        '',
        'usage: phone-bench <command> [flags]',
        '',
        'commands:',
        '  apple-status            read the identity of the attached device',
        '  apple-pwn               run the bootrom exploit that fits the chip',
        '  apple-boot              run the boot chain, up to a stage',
        '  apple-fetch             fetch the payloads into the library',
        '  apple-kexec             upload a kernel and a device tree over the console',
        '  xiaomi <command>        the Xiaomi phone: status, unlock-check, unlock, login,',
        '                          bind-phone, logout',
        '',
        'flags:',
        '  --exploit               allow a run that writes to the device',
        '  --dry-run               print the plan and stop, whatever else is asked',
        '  --stage <name>          the stage to run: limera1n, ibss_dfu, ibss, payload',
        '  --zimage <file>         the kernel image, for apple-kexec',
        '  --dtb <file>            the device tree, for apple-kexec',
        '  --stub <file>           the entry stub, for apple-kexec',
        '  --json                  print the device as JSON',
        '  xiaomi flags: --serial --product --zone --yes --save-session --erase-all-data',
        '                --channel --code --email-code --captcha --phone --vtoken --replace',
        '                --send-code',
        '',
        'exit codes: 0 done, 1 read-only, 2 refused',
    ].join('\n');
}

switch (options.command) {
    case 'help':
        print(usage());
        quit(EXIT.ok);
        break;
    case 'version':
        print('phone-bench 0.1.0');
        quit(EXIT.ok);
        break;
    case 'apple-fetch':
        await runFetch(options);
        break;
    case 'apple-status':
        await runStatus(options);
        break;
    case 'apple-pwn':
        await runPwn(options);
        break;
    case 'apple-boot':
        await runBoot(options);
        break;
    case 'apple-kexec':
        await runKexec(options);
        break;
    case 'xiaomi':
        quit(await runXiaomi(options));
        break;
    default:
        print(usage());
        quit(EXIT.refused);
        break;
}

/**
 * Fetches the payloads into the library.
 *
 * The fetch is the only command that writes to the disk and the only one
 * that talks to the network, and it is read-only with regard to the
 * device: there is no gate for it.
 */
async function runFetch(options: Options): Promise<never> {
    const root = library();
    print(`library: ${root}`);
    print('');
    try {
        const records = await fetchBootImages(root);
        print(formatFetches(records));
        quit(EXIT.ok);
    } catch (error) {
        print(`error: ${message(error)}`);
        quit(EXIT.refused);
    }
}

/**
 * Reads the identity of the attached device.
 *
 * Nothing is sent to the device: the command reads the serial and stops.
 */
async function runStatus(options: Options): Promise<never> {
    const usb = await createUsb();
    if (!usb) {
        print('error: no WebUSB backend');
        quit(EXIT.refused);
    }

    const devices = (await usb.getDevices()).filter((candidate) => isAppleDfu(candidate));
    if (devices.length === 0) {
        print('no Apple DFU or recovery device is attached');
        quit(EXIT.readOnly);
    }
    if (devices.length > 1) {
        print(`${devices.length} Apple devices are attached; unplug the ones you do not want`);
        quit(EXIT.readOnly);
    }

    const identity = readIdentity(devices[0] as DfuDevice);
    const report = describeDevice(identity);
    if (options.json) {
        print(deviceJson(report));
    } else {
        print(formatDevice(report));
    }
    quit(EXIT.ok);
}

/**
 * Runs the bootrom exploit that fits the chip.
 *
 * The exploit is SHAtter for the iPhone 4's chip and limera1n for the chips
 * before it. The gate is `--exploit`: without it the plan is printed and
 * nothing is sent.
 */
async function runPwn(options: Options): Promise<never> {
    const usb = await createUsb();
    if (!usb) {
        print('error: no WebUSB backend');
        quit(EXIT.refused);
    }

    const device = await findAppleDevice(usb, '');
    if (device === undefined) {
        print('no Apple DFU or recovery device is attached');
        quit(EXIT.readOnly);
    }
    const identity = readIdentity(device);

    const exploit = exploitForDevice(identity.cpid);
    const plan = exploit.name === 'shatter' ? shatterPlan(identity) : limera1nPlan(identity);
    print(formatPlan(plan));

    if (options.dryRun) {
        print('');
        print('dry run — nothing was sent to the device');
        quit(EXIT.ok);
    }
    if (!options.exploit) {
        print('');
        print('read-only run — pass --exploit to run the exploit');
        quit(EXIT.readOnly);
    }

    // The guards, before a byte goes out.
    if (identity.identity.isPwned) {
        refuse(
            `the device is already pwned (${identity.identity.pwned}); the exploit needs PLAIN DFU — re-pwn it first`,
        );
    }
    if (device.productId !== 0x1227) {
        refuse('the device is in recovery mode, where the exploit cannot run; enter DFU mode');
    }
    if (!identity.identity.secureRom) {
        refuse('this is not SecureROM DFU mode (LLB/iBSS DFU); the exploit starts from plain SecureROM DFU');
    }
    if (!exploit.implemented) {
        refuse(`the ${exploit.name} exploit is not implemented by the bench`);
    }

    if (exploit.name === 'shatter') {
        const shellcode = loadPinned(
            payloadPaths(library(), 'payloads/shatter', SHATTER_SHELLCODE),
            SHATTER_SHELLCODE,
            'the SHAtter shellcode',
        );
        const { runShatter } = await import('@phone-bench/core');
        const steps = await runShatter(
            { cpid: identity.cpid, ecid: identity.ecid },
            shellcode,
            {
                findDevice: async (ecid: string) => findAppleDevice(usb, ecid),
                sleep,
                onStep: (step) => print(`step: ${step.step} -> ${step.result}`),
            },
        );
        print('');
        print(formatSteps(steps.steps));
        print(`the device came back as ${steps.device.serialNumber}`);
        quit(EXIT.ok);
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
    const { runLimera1nStage } = await import('@phone-bench/core');
    const outcome = await runLimera1nStage(
        { cpid: identity.cpid, ecid: identity.ecid },
        shellcode,
        {
            findDevice: async (ecid: string) => findAppleDevice(usb, ecid),
            sleep,
            onStep: (step) => print(`step: ${step.step} -> ${step.result}`),
        },
    );
    print('');
    print(formatSteps(outcome.steps));
    print(`the device came back as ${outcome.device.serialNumber}`);
    quit(EXIT.ok);
}

/**
 * Runs the boot chain.
 *
 * The chain is apple.py's `boot()`: Apple's iBSS DFU image, then syringe's
 * patched iBSS and the iBoot command `go`, then the openiBoot image and
 * the jump. `--stage limera1n` runs the exploit that comes first.
 */
async function runBoot(options: Options): Promise<never> {
    const usb = await createUsb();
    if (!usb) {
        print('error: no WebUSB backend');
        quit(EXIT.refused);
    }

    const device = await findAppleDevice(usb, '');
    if (device === undefined) {
        print('no Apple DFU or recovery device is attached');
        quit(EXIT.readOnly);
    }
    const identity = readIdentity(device);

    print(formatPlan(bootPlan(identity, options.stage)));

    if (options.dryRun) {
        print('');
        print('dry run — nothing was sent to the device');
        quit(EXIT.ok);
    }
    if (!options.exploit) {
        print('');
        print('read-only run — pass --exploit to run the chain');
        quit(EXIT.readOnly);
    }

    // The guards, before a byte goes out.
    if (options.stage === 'limera1n') {
        if (identity.identity.isPwned) {
            refuse(
                `the device is already pwned (${identity.identity.pwned}); the exploit needs PLAIN DFU — re-pwn it first`,
            );
        }
        if (device.productId !== 0x1227) {
            refuse('the device is in recovery mode, where the exploit cannot run; enter DFU mode');
        }
        if (!identity.identity.secureRom) {
            refuse('this is not SecureROM DFU mode (LLB/iBSS DFU); the exploit starts from plain SecureROM DFU');
        }
    }
    if (options.stage !== 'ibss_dfu' && identity.cpid !== '8930') {
        refuse(
            `the boot chain is built for the iPhone 4 (CPID 8930); this chip is CPID:${identity.cpid || '?'}`,
        );
    }

    const ecid = identity.ecid;
    const host = {
        findDevice: async (wanted: string) => findAppleDevice(usb, wanted),
        findConsole: async () => findOibConsole(usb),
        sleep,
        onStep: (step: { step: string; result: string }) => print(`step: ${step.step} -> ${step.result}`),
    };

    if (options.stage === 'limera1n') {
        // Syringe's payload, not ipwndfu's shellcode — see the note at
        // the other limera1n site.
        const shellcode = loadPinned(
            payloadPaths(library(), 'payloads/syringe', SYRINGE_PAYLOADS.limera1n),
            SYRINGE_PAYLOADS.limera1n,
            "syringe's limera1n payload",
        );
        const { runLimera1nStage } = await import('@phone-bench/core');
        const outcome = await runLimera1nStage(
            { cpid: identity.cpid, ecid },
            shellcode,
            host,
        );
        print('');
        print(formatSteps(outcome.steps));
        print(`the device came back as ${outcome.device.serialNumber}`);
        print('next: --stage ibss_dfu');
        quit(EXIT.ok);
    }

    const images = {
        ibssDfu: loadPinned(
            payloadPaths(library(), 'images', IBSS_DFU),
            IBSS_DFU,
            "Apple's iBSS DFU image",
        ),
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

    const { runBootChain } = await import('@phone-bench/core');
    const outcome = await runBootChain(
        { cpid: identity.cpid, ecid },
        images,
        host,
        options.stage,
    );
    print('');
    print(formatSteps(outcome.steps));

    // The console comes up a moment after the jump, and it comes up as a
    // DIFFERENT USB device (0525:1280). apple.py's `boot()` waits for the
    // device to come back and reports its state; asking once would report
    // "not yet" for a chain that worked.
    if (options.stage === 'payload') {
        print('');
        print(await waitForConsole(usb));
    } else {
        print(`the device came back as ${outcome.device.serialNumber}`);
    }
    quit(EXIT.ok);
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
async function runKexec(options: Options): Promise<never> {
    if (options.zimage === undefined) {
        print('error: --zimage needs the kernel image');
        quit(EXIT.refused);
    }

    const usb = await createUsb();
    if (!usb) {
        print('error: no WebUSB backend');
        quit(EXIT.refused);
    }

    const console_ = await findOibConsole(usb);
    if (console_ === undefined) {
        print('no openiBoot console is attached (0525:1280)');
        print('the device has to be in openiBoot first: phone-bench apple-boot --stage payload --exploit');
        quit(EXIT.readOnly);
    }

    print(formatPlan(kexecPlan(options)));

    if (options.dryRun) {
        print('');
        print('dry run — nothing was sent to the device');
        quit(EXIT.ok);
    }
    if (!options.exploit) {
        print('');
        print('read-only run — pass --exploit to upload and jump');
        quit(EXIT.readOnly);
    }

    const zimage = readFile(options.zimage);
    const dtb = options.dtb !== undefined ? readFile(options.dtb) : undefined;
    const stub = options.stub !== undefined ? readFile(options.stub) : buildOibEntryStub();

    const console = new OibConsole(console_ as DfuDevice, {
        onStep: (step) => print(`step: ${step.step} -> ${step.result}`),
    });
    await console.open();
    try {
        // apple.py's `oib()`: the device tree, the kernel and the entry
        // stub, in that order, with a drain before the first file and
        // after every one.
        const output = await console.upload([
            ...(dtb !== undefined ? [{ data: dtb, address: OIB_DTB_ADDRESS }] : []),
            { data: zimage, address: OIB_ZIMAGE_ADDRESS },
            { data: stub, address: OIB_STUB_ADDRESS },
        ]);
        if (output !== '') {
            print('');
            print(output.trimEnd());
        }
        await console.jump(OIB_STUB_ADDRESS);
    } finally {
        await console.close();
    }
    print('');
    print('the kernel was started; the console is gone');
    quit(EXIT.ok);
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

/** The message of a thrown value. */
function message(error: unknown): string {
    if (error instanceof Error) return error.message;
    return String(error);
}
