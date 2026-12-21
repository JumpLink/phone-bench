// The Apple commands: the devices on USB, the bootrom exploits, the boot
// chain and everything that runs over it afterwards.
//
// The commands are apple.py's, one for one. Every one is thin: the protocol
// is in @phone-bench/core, the machine access in @phone-bench/host, and this
// file only parses the flags, prints the record and moves text around.

import { homedir } from 'node:os';

import GLib from 'gi://GLib';

import {
    UsageError,
    _,
    AppleDeviceError,
    deviceRecord,
    fmt,
    modeLabel,
    waitForDfu,
    watch,
} from '@phone-bench/core';

import {
    appleStatus,
    boot,
    deployTools,
    discover,
    fetchIbssDfu,
    fetchShellcode,
    fetchSyringe,
    libraryRoot,
    linuxKexec,
    linuxKey,
    linuxScreenshot,
    linuxShell,
    oibSession,
    picoButtons,
    pwn,
} from '@phone-bench/host';
import type { ShellRecord } from '@phone-bench/host';

import { command, jsonOption } from '../command.js';
import { EXIT } from '../exit.js';

/** The steps of entering DFU mode by hand. */
const DFU_ENTRY_STEPS = [
    'Connect the device to USB. The screen may show anything.',
    'Hold Power and Home together until the screen is black (about 10 seconds).',
    'Let go of Power and keep holding Home until the host reports DFU mode (up to 15 seconds).',
    'An Apple logo or a cable-and-computer picture means recovery mode, not DFU: hold Power and Home until the screen is black and try again.',
];

/** The data directory of the payload library. */
function library(): string {
    return libraryRoot(GLib.getenv('XDG_DATA_HOME') ?? undefined, homedir());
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

/** The options every command that talks to the phone's shell shares. */
const shellOptions = {
    host: { type: 'string', default: '10.0.0.2', describe: _("the phone's address (default: 10.0.0.2)") },
    port: { type: 'number', default: 2323, describe: _('shell port (default: 2323)') },
} as const;

export const appleCommands = [
    command({
        name: 'apple-status',
        describe: _('list Apple devices on USB and their DFU state'),
        options: { json: jsonOption() },
        run: (args) => {
            const record = appleStatus();
            if (args.json) {
                console.log(JSON.stringify(record, null, 2));
            } else if (record.devices.length === 0) {
                console.log(_('No Apple device found on USB.'));
            } else {
                for (const device of record.devices) {
                    console.log(fmt(_('USB {usb}  {label}'), { usb: device.usb, label: modeLabel(device) }));
                }
            }
            return EXIT.ok;
        },
    }),

    command({
        name: 'apple-dfu-enter',
        describe: _('show the button steps and wait until an Apple device is in DFU mode'),
        options: {
            port: { type: 'string', describe: _('USB sysfs name of one device, for example 1-9') },
            'wait-timeout': {
                type: 'number',
                default: 120,
                describe: _('seconds to wait (default: 120, maximum: 3600)'),
            },
            json: jsonOption(),
        },
        run: async (args) => {
            if (!args.json) {
                console.error(fmt(_('Entering DFU mode ({id}):'), { id: '05ac:1227' }));
                DFU_ENTRY_STEPS.forEach((step, index) =>
                    console.error(fmt(_('  {number}. {step}'), { number: index + 1, step: _(step) })),
                );
            }
            const { device, wait } = await waitForDfu(
                args.waitTimeout,
                {
                    discover,
                    clock: () => Date.now() / 1000,
                    sleep: (seconds) => sleep(seconds * 1000),
                    onChange: (current) => {
                        if (!args.json) console.error(fmt(_('USB: {current}'), { current }));
                    },
                },
                { port: args.port },
            );
            const record = deviceRecord(device);
            if (record.next_step !== 'exploit' && record.next_step !== 'boot_payload') {
                throw new AppleDeviceError(
                    fmt(
                        _(
                            'DFU mode reached, but not SecureROM DFU (next step: {next}); reconnect the device in DFU mode',
                        ),
                        { next: record.next_step ?? '-' },
                    ),
                );
            }
            if (args.json) {
                console.log(JSON.stringify({ ...record, wait }, null, 2));
            } else {
                console.log(
                    fmt(_('DFU mode reached: USB {usb}, {next}'), {
                        usb: device.sysfsName,
                        next: record.next_step,
                    }),
                );
            }
            return EXIT.ok;
        },
    }),

    command({
        name: 'apple-fetch',
        describe: _('download the limera1n shellcode into the managed library'),
        options: {
            exploit: {
                choices: ['shatter', 'limera1n'] as const,
                describe: _("fetch only this exploit's shellcode"),
            },
            json: jsonOption(),
        },
        run: async (args) => {
            const root = library();
            const records = [];
            // The same set apple.py's `apple-fetch` fills: the exploit
            // shellcodes, Apple's iBSS and syringe's iBSS/iBoot. The syringe
            // limera1n payload and openiBoot are assembled locally.
            for (const exploit of args.exploit !== undefined
                ? [args.exploit]
                : (['limera1n', 'shatter'] as const)) {
                records.push(await fetchShellcode(root, exploit));
            }
            records.push(await fetchIbssDfu(root));
            records.push(await fetchSyringe(root, 'ibss'));
            records.push(await fetchSyringe(root, 'iboot'));
            if (args.json) {
                console.log(JSON.stringify(records, null, 2));
            } else {
                for (const record of records) {
                    console.log(
                        fmt(_('{name} {action} at {path}'), {
                            name: record.name,
                            action: record.action,
                            path: record.path,
                        }),
                    );
                }
            }
            return EXIT.ok;
        },
    }),

    command({
        name: 'apple-pwn',
        describe: _('run the limera1n bootrom exploit on an Apple device in DFU mode'),
        options: {
            port: { type: 'string', describe: _('USB sysfs name of one device') },
            ecid: { type: 'string', describe: _('chip ID from apple-status') },
            wait: { type: 'number', default: 0, describe: _('wait this long for DFU mode first') },
            exploit: {
                choices: ['shatter', 'limera1n', 'limera1n-syringe'] as const,
                describe: _('bootrom exploit; the default is the one for the chip'),
            },
            shellcode: {
                type: 'string',
                describe: _('shellcode file to use instead of the managed library'),
            },
            'dry-run': {
                type: 'boolean',
                default: false,
                describe: _('build the payload without opening USB'),
            },
            json: jsonOption(),
        },
        run: async (args) => {
            const record = await pwn({
                port: args.port,
                ecid: args.ecid,
                waitSeconds: args.wait,
                exploit: args.exploit,
                shellcodeFile: args.shellcode,
                dryRun: args.dryRun,
            });
            if (args.json) {
                console.log(JSON.stringify(record, null, 2));
            } else if (record.already === true) {
                console.log(
                    fmt(_('The device is already in pwned DFU mode ({pwned}).'), {
                        pwned: record.pwned ?? '',
                    }),
                );
            } else if (record.dry_run === true) {
                console.log(_('Dry run; no USB device was opened.'));
                console.log(
                    fmt(_('{exploit} payload for iBoot {bootrom}: {bytes} bytes, SHA-256 {sha256}'), {
                        exploit: record.exploit ?? '',
                        bootrom: record.bootrom ?? '',
                        bytes: record.payload_bytes ?? 0,
                        sha256: record.payload_sha256 ?? '',
                    }),
                );
            } else {
                console.log(
                    fmt(_('The device is now in pwned DFU mode ({exploit}, {pwned}).'), {
                        exploit: record.exploit ?? '',
                        pwned: record.pwned ?? '',
                    }),
                );
            }
            return EXIT.ok;
        },
    }),

    command({
        name: 'apple-watch',
        describe: _("show the iPhone's mode live and report every change on USB"),
        options: {
            port: { type: 'string', describe: _('USB sysfs name of one device') },
            until: {
                choices: ['dfu', 'pwned', 'recovery', 'normal', 'secure_rom', 'fresh_dfu'] as const,
                default: 'dfu' as const,
                describe: _('stop when this is reached (default: DFU mode)'),
            },
            'wait-timeout': {
                type: 'number',
                default: 120,
                describe: _('seconds to watch (default: 120, maximum: 3600)'),
            },
            json: jsonOption(),
        },
        run: async (args) => {
            const stamp = (): string => GLib.DateTime.new_now_local().format('%H:%M:%S') ?? '';
            const changes: { time: string; devices: unknown }[] = [];
            const result = await watch(
                args.until,
                args.waitTimeout,
                {
                    read: () => appleStatus(),
                    clock: () => Date.now() / 1000,
                    sleep: (milliseconds) => sleep(milliseconds),
                    onChange: (devices) => {
                        changes.push({ time: stamp(), devices });
                        if (args.json) return;
                        if (devices.length === 0) {
                            console.log(fmt(_('{time}  no Apple device on USB'), { time: stamp() }));
                        }
                        for (const device of devices) {
                            console.log(
                                fmt(_('{time}  USB {usb}  {label}'), {
                                    time: stamp(),
                                    usb: device.usb,
                                    label: modeLabel(device),
                                }),
                            );
                        }
                    },
                },
                args.port,
            );
            if (args.json) {
                console.log(JSON.stringify({ ...result, changes }, null, 2));
            } else if (result.reached) {
                console.log(
                    fmt(_('Reached: {until} after {elapsed} seconds'), {
                        until: args.until,
                        elapsed: result.elapsed_seconds,
                    }),
                );
            } else {
                console.log(
                    fmt(_('Not reached within {timeout} seconds: {until}'), {
                        timeout: args.waitTimeout,
                        until: args.until,
                    }),
                );
            }
            return result.reached ? EXIT.ok : EXIT.readOnly;
        },
    }),

    command({
        name: 'apple-boot',
        describe: _('load iBSS and openiBoot over pwned DFU or recovery mode, all in RAM'),
        options: {
            port: { type: 'string', describe: _('USB sysfs name of one device') },
            ecid: { type: 'string', describe: _('chip ID from apple-status') },
            stage: {
                choices: ['auto', 'ibss_dfu', 'ibss', 'payload'] as const,
                default: 'auto' as const,
                describe: _("where to continue (default: from the device's USB state)"),
            },
            payload: {
                type: 'string',
                describe: _('raw image to jump to (default: openiBoot from the library)'),
            },
            json: jsonOption(),
        },
        run: async (args) => {
            const record = await boot({
                port: args.port,
                ecid: args.ecid,
                stage: args.stage,
                payload: args.payload,
            });
            if (args.json) {
                console.log(JSON.stringify(record, null, 2));
            } else {
                console.log(
                    fmt(_('Stages completed on USB {usb}: {steps}; the device is now in {state} mode.'), {
                        usb: record.usb,
                        steps: record.steps.map((step) => step.step).join(', '),
                        state: record.state,
                    }),
                );
            }
            return EXIT.ok;
        },
    }),

    command({
        name: 'apple-oib',
        describe: _('talk to the running openiBoot console: send files, run commands, jump'),
        options: {
            port: { type: 'string', describe: _('USB sysfs name of one console') },
            send: {
                type: 'string',
                array: true,
                describe: _('upload a file to a RAM address (repeatable), e.g. zImage@0x10000000'),
            },
            command: {
                type: 'string',
                array: true,
                describe: _('openiBoot console command to run (repeatable)'),
            },
            jump: { type: 'string', describe: _('jump to this address after sending') },
            json: jsonOption(),
        },
        run: async (args) => {
            const files: { path: string; address: string }[] = [];
            for (const spec of args.send ?? []) {
                const at = spec.lastIndexOf('@');
                const path = at > 0 ? spec.slice(0, at) : '';
                const address = at > 0 ? spec.slice(at + 1) : '';
                if (path === '' || address === '') {
                    throw new UsageError(_('--send takes FILE@ADDRESS, e.g. zImage@0x10000000'));
                }
                files.push({ path, address });
            }

            const record = await oibSession(
                { port: args.port, commands: args.command, files, jump: args.jump },
                { onStep: (step) => console.log(`step: ${step.step} -> ${step.result}`) },
            );
            if (args.json) {
                console.log(JSON.stringify(record, null, 2));
            } else {
                for (const entry of record.sent) {
                    if ('jumped' in entry) {
                        console.log(
                            fmt(_('Jumped to {address}.'), {
                                address: `0x${(entry['jumped'] as number).toString(16)}`,
                            }),
                        );
                    } else {
                        console.log(
                            fmt(_('Sent {bytes} bytes to {address} from {path}.'), {
                                bytes: entry['bytes'] as number,
                                address: `0x${(entry['address'] as number).toString(16)}`,
                                path: entry['path'] as string,
                            }),
                        );
                    }
                }
                console.log(record.output.endsWith('\n') ? record.output.slice(0, -1) : record.output);
            }
            return EXIT.ok;
        },
    }),

    command({
        name: 'apple-linux',
        describe: _('run commands in the Linux shell on the iPhone over TCP'),
        options: {
            ...shellOptions,
            cmd: { type: 'string', array: true, describe: _('command to run (repeatable)') },
            timeout: { type: 'number', default: 10, describe: _('seconds per command (default: 10)') },
            json: jsonOption(),
        },
        run: async (args) => {
            const commands = args.cmd ?? [];
            if (commands.length === 0) throw new UsageError(_('give at least one --cmd to run in the shell'));
            const records: ShellRecord[] = [];
            for (const text of commands) {
                records.push(
                    await linuxShell(text, { host: args.host, port: args.port, timeout: args.timeout }),
                );
            }
            if (args.json) {
                console.log(JSON.stringify(records, null, 2));
            } else {
                for (const record of records) {
                    console.log(record.output.endsWith('\n') ? record.output.slice(0, -1) : record.output);
                }
            }
            return EXIT.ok;
        },
    }),

    command({
        name: 'apple-screenshot',
        describe: _("grab the iPhone's framebuffer over the Linux shell and save it as a PNG"),
        options: {
            ...shellOptions,
            timeout: { type: 'number', default: 30, describe: _('seconds per command (default: 30)') },
            output: { type: 'string', describe: _('PNG file to write (default: phone-screen.png)') },
            source: {
                choices: ['auto', 'fb', 'scanout'] as const,
                default: 'auto' as const,
                describe: _(
                    'what to read: /dev/fb0, the scanout buffer under simpledrm, or auto (default: auto)',
                ),
            },
            json: jsonOption(),
        },
        run: async (args) => {
            const record = await linuxScreenshot({
                host: args.host,
                port: args.port,
                timeout: args.timeout,
                output: args.output,
                source: args.source,
            });
            if (args.json) {
                console.log(JSON.stringify(record, null, 2));
            } else {
                console.log(
                    fmt(_('Wrote {width}x{height} from {host} to {path} ({bytes} bytes).'), {
                        width: record.width,
                        height: record.height,
                        host: record.host,
                        path: record.path,
                        bytes: record.bytes,
                    }),
                );
            }
            return EXIT.ok;
        },
    }),

    command({
        name: 'apple-key <keys..>',
        describe: _("press the iPhone's buttons from the host by injecting input events"),
        positionals: {
            keys: {
                type: 'string',
                array: true,
                describe: _('home, power, volup, voldown or ringer; pressed in order'),
            },
        },
        options: {
            ...shellOptions,
            hold: {
                type: 'number',
                default: 100,
                describe: _('milliseconds each key stays down (default: 100)'),
            },
            timeout: { type: 'number', default: 30, describe: _('seconds per command (default: 30)') },
            json: jsonOption(),
        },
        run: async (args) => {
            const record = await linuxKey(args.keys ?? [], {
                holdMs: args.hold,
                host: args.host,
                port: args.port,
                timeout: args.timeout,
            });
            if (args.json) {
                console.log(JSON.stringify(record, null, 2));
            } else {
                console.log(
                    fmt(_('Pressed {keys} on {device}.'), {
                        keys: record.keys.join(' '),
                        device: record.device,
                    }),
                );
            }
            return EXIT.ok;
        },
    }),

    command({
        name: 'apple-kexec',
        describe: _("boot a new kernel from the iPhone's running Linux, without DFU"),
        options: {
            zimage: { type: 'string', demandOption: true, describe: _('kernel zImage') },
            dtb: { type: 'string', demandOption: true, describe: _('device tree blob') },
            ...shellOptions,
            'serve-address': {
                type: 'string',
                default: '10.0.0.1',
                describe: _('host address the phone fetches the files from (default: 10.0.0.1)'),
            },
            'load-only': {
                type: 'boolean',
                default: false,
                describe: _('load and check the kernel, but do not jump'),
            },
            'boot-timeout': {
                type: 'number',
                default: 180,
                describe: _("seconds to wait for the new kernel's shell (default: 180)"),
            },
            json: jsonOption(),
        },
        run: async (args) => {
            const record = await linuxKexec({
                zimage: args.zimage,
                dtb: args.dtb,
                host: args.host,
                port: args.port,
                serveAddress: args.serveAddress,
                loadOnly: args.loadOnly,
                bootTimeout: args.bootTimeout,
            });
            if (args.json) {
                console.log(JSON.stringify(record, null, 2));
            } else if (record.booted) {
                console.log(
                    fmt(_('Booted {new} after {seconds} s (was {old}).'), {
                        new: record.new_version ?? '',
                        seconds: record.seconds ?? 0,
                        old: record.old_version,
                    }),
                );
            } else {
                console.log(_('Loaded the kernel; it boots on the next kexec reboot.'));
            }
            return EXIT.ok;
        },
    }),

    command({
        name: 'apple-tools',
        describe: _("copy the bring-up tools to the phone's /tmp"),
        options: {
            from: { type: 'string', demandOption: true, describe: _('directory with the built tools') },
            file: { type: 'string', array: true, describe: _('only this file (repeatable)') },
            ...shellOptions,
            'serve-address': {
                type: 'string',
                default: '10.0.0.1',
                describe: _('host address the phone fetches the files from (default: 10.0.0.1)'),
            },
            json: jsonOption(),
        },
        run: async (args) => {
            const record = await deployTools({
                sourceDir: args.from,
                files: args.file,
                host: args.host,
                port: args.port,
                serveAddress: args.serveAddress,
            });
            if (args.json) {
                console.log(JSON.stringify(record, null, 2));
            } else {
                console.log(fmt(_('Copied to the phone: {files}'), { files: record.files.join(' ') }));
            }
            return EXIT.ok;
        },
    }),

    command({
        name: 'buttons <command..>',
        describe: _('send a command to the Pico button box of the phone bench'),
        positionals: {
            command: {
                type: 'string',
                array: true,
                describe: _('box command, e.g. dfu, restart, press home 500 or hold power'),
            },
        },
        options: {
            port: {
                type: 'string',
                describe: _('serial port (default: the Pico found under /dev/serial/by-id)'),
            },
            timeout: {
                type: 'number',
                default: 60,
                describe: _("seconds to wait for the box's answer (default: 60)"),
            },
            json: jsonOption(),
        },
        run: (args) => {
            const record = picoButtons({
                commands: [(args.command as string[]).join(' ')],
                port: args.port,
                timeout: args.timeout,
            });
            if (args.json) {
                console.log(JSON.stringify(record, null, 2));
            } else {
                for (const entry of record.commands) for (const line of entry.output) console.log(line);
            }
            return EXIT.ok;
        },
    }),
];
