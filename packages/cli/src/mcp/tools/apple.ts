// The Apple tools. The schemas and descriptions are apple.py's MCP contract,
// one for one: another agent reads them, so they are not paraphrased.
//
// The one that writes to the phone is the exploit; the rest either read USB,
// talk to the phone's own shell, or fill the managed library.

import { homedir } from 'node:os';

import GLib from 'gi://GLib';

import {
    appleStatus,
    boot,
    fetchIbssDfu,
    fetchShellcode,
    fetchSyringe,
    libraryRoot,
    linuxKey,
    linuxScreenshot,
    linuxShell,
    oibSession,
    pwn,
} from '@phone-bench/host';

import { schema } from '../tool.js';
import type { Tool } from '../tool.js';

/** An optional text argument; an empty one counts as missing. */
const text = (value: unknown): string | undefined =>
    value === undefined || value === null || value === '' ? undefined : String(value);

/** An optional number argument; an empty one counts as missing. */
const number = (value: unknown): number | undefined =>
    value === undefined || value === null || value === '' ? undefined : Number(value);

/** The default library root of this machine. */
function library(): string {
    return libraryRoot(GLib.getenv('XDG_DATA_HOME') ?? undefined, homedir());
}

export const appleTools: readonly Tool[] = [
    {
        name: 'apple_status',
        description:
            'Apple devices on USB (05ac: dfu 1227, recovery 1281, iOS mode) with the chip ID, SecureROM version, whether DFU is pwned, the bootrom exploit that applies and next_step: enter_dfu (someone holds Power and Home), exploit (run apple_dfu_pwn) or boot_payload (not built yet). Reading never raises the Trust dialog on the phone.',
        inputSchema: schema(),
        readOnly: true,
        handler: () => appleStatus(),
    },
    {
        name: 'apple_dfu_pwn',
        description:
            'Run a bootrom exploit on an Apple device in SecureROM DFU mode: SHAtter on S5L8930 (iPhone 4), limera1n on S5L8920/8922 (iPhone 3GS and the generation before); optionally wait_seconds for someone to hold Power and Home. Writes SecureROM RAM only, never NAND or NOR; a reboot leaves pwned DFU. Not reliable: retry from a fresh DFU entry.',
        inputSchema: schema(
            {
                port: {
                    type: 'string',
                    description: 'USB sysfs name of one device from apple_status, e.g. 1-9',
                },
                ecid: { type: 'string', description: 'chip ID from apple_status, when several are in DFU' },
                exploit: {
                    type: 'string',
                    enum: ['shatter', 'limera1n'],
                    description: 'override the exploit the chip gets by default',
                },
                wait_seconds: {
                    type: 'number',
                    description: 'wait this long for DFU mode first (1 to 3600)',
                },
            },
            [],
        ),
        readOnly: false,
        handler: (args) =>
            pwn({
                port: text(args['port']),
                ecid: text(args['ecid']),
                exploit: text(args['exploit']),
                waitSeconds: number(args['wait_seconds']),
            }),
    },
    {
        name: 'apple_boot',
        description:
            "Continue from pwned DFU into openiBoot: Apple's iBSS, syringe's patched iBSS, `go`, then the payload at 0x41000000 (default: the openiBoot image from the library). Everything stays in RAM. stage continues a chain that stopped (auto reads the USB state).",
        inputSchema: schema(
            {
                payload: {
                    type: 'string',
                    description: 'raw image to jump to; default: openiBoot from the library',
                },
                stage: { type: 'string', enum: ['auto', 'ibss_dfu', 'ibss', 'payload'] },
                port: {
                    type: 'string',
                    description: 'USB sysfs name of one device from apple_status, e.g. 1-9',
                },
                ecid: { type: 'string', description: 'chip ID from apple_status' },
            },
            [],
        ),
        readOnly: false,
        handler: (args) =>
            boot({
                payload: text(args['payload']),
                stage: text(args['stage']) as 'auto' | 'ibss_dfu' | 'ibss' | 'payload' | undefined,
                port: text(args['port']),
                ecid: text(args['ecid']),
            }),
    },
    {
        name: 'apple_oib',
        description:
            'Talk to a running openiBoot console (0525:1280): upload files to RAM addresses, run console commands and optionally jump. This is how a kernel, device tree and initramfs are handed over after apple_boot. Everything stays in RAM.',
        inputSchema: schema(
            {
                port: {
                    type: 'string',
                    description: 'USB sysfs name of one device from apple_status, e.g. 1-9',
                },
                commands: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'console commands, e.g. version',
                },
                files: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            path: { type: 'string', description: 'local file to upload' },
                            address: { type: 'string', description: 'RAM address, e.g. 0x10000000' },
                        },
                        required: ['path', 'address'],
                        additionalProperties: false,
                    },
                    description: 'files to upload before the commands',
                },
                jump: {
                    type: 'string',
                    description: 'address to jump to after the commands, e.g. 0x0d000000',
                },
            },
            [],
        ),
        readOnly: false,
        handler: (args) =>
            oibSession({
                port: text(args['port']),
                commands: args['commands'] as string[] | undefined,
                files: args['files'] as { path: string; address: string }[] | undefined,
                jump: text(args['jump']),
            }),
    },
    {
        name: 'apple_linux',
        description:
            'Run shell commands on the Linux bring-up system on the iPhone over TCP (the initramfs root shell). Only the host side of the USB Ethernet gadget has to be up; no USB access or lease is needed. Returns the output and exit status of each command.',
        inputSchema: schema(
            {
                commands: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'shell commands to run in order, e.g. uname -a',
                },
                host: { type: 'string', description: "the phone's address (default 10.0.0.2)" },
                port: { type: 'integer', description: 'shell port (default 2323)' },
                timeout: { type: 'number', description: 'seconds per command (default 10)' },
            },
            [],
        ),
        readOnly: false,
        handler: async (args) => {
            const commands = (args['commands'] as string[] | undefined) ?? [];
            const records = [];
            for (const command of commands) {
                records.push(
                    await linuxShell(command, {
                        host: text(args['host']),
                        port: number(args['port']),
                        timeout: number(args['timeout']),
                    }),
                );
            }
            return records;
        },
    },
    {
        name: 'apple_screenshot',
        description:
            "Grab the iPhone's framebuffer over the Linux shell and save it as a PNG on the host. An exact screenshot of the phone display without a camera. Needs the bring-up Linux shell (/dev/fb0 has to exist on the phone).",
        inputSchema: schema(
            {
                host: { type: 'string', description: "the phone's address (default 10.0.0.2)" },
                port: { type: 'integer', description: 'shell port (default 2323)' },
                timeout: { type: 'number', description: 'seconds per command (default 30)' },
                output: { type: 'string', description: 'PNG file to write (default phone-screen.png)' },
                source: {
                    type: 'string',
                    enum: ['auto', 'fb', 'scanout'],
                    description:
                        'fb = /dev/fb0; scanout = the buffer the panel shows under simpledrm (what sway draws; needs i2c-probe with dump); auto (default) picks scanout when possible',
                },
            },
            [],
        ),
        readOnly: false,
        handler: (args) =>
            linuxScreenshot({
                host: text(args['host']),
                port: number(args['port']),
                timeout: number(args['timeout']),
                output: text(args['output']),
                source: text(args['source']) as 'auto' | 'fb' | 'scanout' | undefined,
            }),
    },
    {
        name: 'apple_key',
        description:
            "Press the iPhone's buttons from the host: injects key events into the gpio-keys input device over the Linux shell, so a button-driven UI (Sxmo) reacts as to a real press. Pair with apple_screenshot to see the result.",
        inputSchema: schema(
            {
                keys: {
                    type: 'array',
                    items: { type: 'string', enum: ['home', 'power', 'volup', 'voldown', 'ringer'] },
                    description: 'keys pressed in order',
                },
                hold_ms: { type: 'integer', description: 'milliseconds each key stays down (default 100)' },
                host: { type: 'string', description: "the phone's address (default 10.0.0.2)" },
                port: { type: 'integer', description: 'shell port (default 2323)' },
                timeout: { type: 'number', description: 'seconds per command (default 30)' },
            },
            ['keys'],
        ),
        readOnly: false,
        handler: (args) =>
            linuxKey((args['keys'] as string[] | undefined) ?? [], {
                holdMs: number(args['hold_ms']),
                host: text(args['host']),
                port: number(args['port']),
                timeout: number(args['timeout']),
            }),
    },
    {
        name: 'apple_fetch',
        description:
            'Download the GPLv3 shellcode of SHAtter and limera1n from ipwndfu (pinned commit) into the managed library after checking size and SHA-256; apple_dfu_pwn needs them once.',
        inputSchema: schema(),
        readOnly: false,
        handler: async () => [
            await fetchShellcode(library(), 'limera1n'),
            await fetchShellcode(library(), 'shatter'),
            await fetchIbssDfu(library()),
            await fetchSyringe(library(), 'ibss'),
            await fetchSyringe(library(), 'iboot'),
        ],
    },
];
