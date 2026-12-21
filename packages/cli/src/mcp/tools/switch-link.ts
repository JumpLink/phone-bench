// The tools for a running Switch: hekate's bench channel, Sphaira's USB screens
// and bench channel, and sys-botbase. None takes or returns the bench key.

import { EXPORT_WHAT, NYX_ACTIONS } from '@phone-bench/core';
import {
    BenchChannel,
    SwitchRemote,
    benchChannelStatus,
    benchExport,
    benchInstall,
    benchMtp,
    benchReboot,
    benchTitles,
    readNyxStatus,
    sendNyxCommand,
    startUsbJob,
    switchInput,
    switchRemoteStatus,
    switchScreenshot,
    usbJobStatus,
} from '@phone-bench/host';

import { schema } from '../tool.js';
import type { Schema, Tool } from '../tool.js';

type Arguments = Record<string, unknown>;

const HOST: Schema = {
    type: 'string',
    description: "the console's IP or host name; once, then remembered",
};

/** An optional text argument; an empty one counts as missing. */
const text = (value: unknown): string | undefined =>
    value === undefined || value === null || value === '' ? undefined : String(value);
const texts = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
/** How long a job waits for the console; 0 counts as missing. */
const seconds = (args: Arguments): number | undefined => (args.wait_seconds as number) || undefined;
const jobOptions = (args: Arguments) => ({ waitSeconds: seconds(args), dryRun: args.dry_run === true });

const remote = (args: Arguments): SwitchRemote => SwitchRemote.open(text(args.host));
const bench = (args: Arguments) => (): BenchChannel => BenchChannel.open(text(args.host));

export const switchLinkTools: readonly Tool[] = [
    {
        name: 'bench_status',
        description:
            'Ask hekate/Nyx over its USB bench control channel (11ec:a7e3): version, battery and the boot entries by id. Works only while the console sits in the hekate menu with bench_control=1; no jig, no SSH, nobody at the console.',
        inputSchema: schema(),
        readOnly: true,
        handler: () => readNyxStatus(),
    },
    {
        name: 'bench_command',
        description:
            'Send hekate/Nyx a command over the bench control channel; the console leaves the menu at once. boot starts the ini entry with id, ums shares the SD card as USB mass storage (then sd_mount, sd_copy, sd_eject), rcm reboots into RCM, poweroff switches the console off. Check bench_status first.',
        inputSchema: schema(
            {
                action: { type: 'string', enum: NYX_ACTIONS },
                id: { type: 'string', description: 'ini id= of the entry, for boot only' },
            },
            ['action'],
        ),
        readOnly: false,
        handler: (args) => sendNyxCommand(String(args.action), text(args.id)),
    },
    {
        name: 'usb_job',
        description:
            'State of the background jobs of switch_usb_install and switch_usb_export: running with the file and MiB so far, done, or failed with the reason. Pass job for one, else the last five.',
        inputSchema: schema({ job: { type: 'string' } }),
        readOnly: true,
        handler: (args) => usbJobStatus(text(args.job)),
    },
    {
        name: 'switch_usb_install',
        description:
            "Offer .nsp .xci .nsz .xcz and .msp files (or folders of them) to Sphaira's USB install screen, as a background job. The host waits up to wait_seconds for a console showing 057e:3000, so someone must open Sphaira on it, Install, USB, and pick the files. Only files from the user's own legal backups. Follow with usb_job. dry_run lists what would be offered.",
        inputSchema: schema(
            {
                paths: {
                    type: 'array',
                    items: { type: 'string' },
                    minItems: 1,
                    description: 'absolute host paths of files or folders',
                },
                wait_seconds: { type: 'integer', minimum: 1 },
                dry_run: { type: 'boolean' },
            },
            ['paths'],
        ),
        readOnly: false,
        handler: (args) => startUsbJob('install', { paths: texts(args.paths) }, jobOptions(args)),
    },
    {
        name: 'switch_usb_export',
        description:
            "Receive what Sphaira's USB export sends (games, saves) into folder, as a background job; a file appears under its real name only once complete. library lists host folders whose titles, by title id and version, the console should skip. Someone must start the export on the console. Follow with usb_job.",
        inputSchema: schema(
            {
                folder: { type: 'string', description: 'absolute existing host directory' },
                library: { type: 'array', items: { type: 'string' } },
                wait_seconds: { type: 'integer', minimum: 1 },
                dry_run: { type: 'boolean' },
            },
            ['folder'],
        ),
        readOnly: false,
        handler: (args) =>
            startUsbJob(
                'export',
                { folder: String(args.folder), library: texts(args.library) },
                jobOptions(args),
            ),
    },
    {
        name: 'switch_remote_status',
        description:
            "Ask sys-botbase on the running console (Atmosphère) for its version, battery percent and the title id of the program in focus. host (the console's IP on the WLAN) is needed once and is remembered; no network scan.",
        inputSchema: schema({ host: HOST }),
        readOnly: true,
        handler: (args) => switchRemoteStatus(remote(args)),
    },
    {
        name: 'switch_screen',
        description:
            'Take a screenshot of the console through sys-botbase and save it as a JPEG; returns its path, size in bytes and width and height. Read the file to see the screen. Fails with a clear error when the console refuses the capture.',
        inputSchema: schema({ host: HOST }),
        readOnly: true,
        handler: (args) => switchScreenshot(remote(args)),
    },
    {
        name: 'switch_input',
        description:
            "Press buttons or touch the screen of the user's own console under Atmosphère with sys-botbase; take switch_screen before and after to verify what happened. Exactly one of: click (button names, one command each, the host waits wait_ms between them), sequence (steps: button, press, release, wait_ms, or stick LEFT|RIGHT with x and y), touch (list of [x, y] taps on 1280x720), hold ({x, y, ms}), detach (true: remove the virtual controller). Buttons: A B X Y L R ZL ZR PLUS MINUS DLEFT DUP DRIGHT DDOWN LSTICK RSTICK HOME CAPTURE. Only input is sent, never memory access.",
        inputSchema: schema({
            host: HOST,
            click: { type: 'array', items: { type: 'string' }, minItems: 1 },
            wait_ms: { type: 'integer', minimum: 0, description: 'pause between clicks' },
            sequence: {
                type: 'array',
                minItems: 1,
                items: {
                    type: 'object',
                    properties: {
                        button: { type: 'string' },
                        press: { type: 'string' },
                        release: { type: 'string' },
                        wait_ms: { type: 'integer', minimum: 0 },
                        stick: { type: 'string', enum: ['LEFT', 'RIGHT'] },
                        x: { type: 'integer', minimum: -32768, maximum: 32767 },
                        y: { type: 'integer', minimum: -32768, maximum: 32767 },
                    },
                    additionalProperties: false,
                },
            },
            touch: {
                type: 'array',
                minItems: 1,
                items: { type: 'array', items: { type: 'integer' }, minItems: 2, maxItems: 2 },
            },
            hold: {
                type: 'object',
                properties: { x: { type: 'integer' }, y: { type: 'integer' }, ms: { type: 'integer' } },
                required: ['x', 'y', 'ms'],
                additionalProperties: false,
            },
            detach: { type: 'boolean' },
        }),
        readOnly: false,
        handler: (args) => switchInput(args, () => remote(args)),
    },
    {
        name: 'switch_bench_status',
        description:
            "Ask the bench channel of our Sphaira fork (JumpLink/sphaira, branch bench-control; TCP port 6100, HMAC-authenticated with ~/.config/phone-bench/switch-bench.key) for PING and STATUS: version, application mode, MTP state, busy. host is the console's IP, as for switch_remote_status.",
        inputSchema: schema({ host: HOST }),
        readOnly: true,
        handler: (args) => benchChannelStatus(bench(args)),
    },
    {
        name: 'switch_bench_titles',
        description:
            "List the titles Sphaira's bench channel knows (id and name). match keeps only entries whose id or name contains that text, case-insensitive; use it, the full list is long.",
        inputSchema: schema({ host: HOST, match: { type: 'string' } }),
        readOnly: true,
        handler: (args) => benchTitles(bench(args), text(args.match)),
    },
    {
        name: 'switch_bench_mtp',
        description: 'Turn MTP on or off in Sphaira through the bench channel.',
        inputSchema: schema({ host: HOST, enabled: { type: 'boolean' } }, ['enabled']),
        readOnly: false,
        handler: (args) => benchMtp(bench(args), args.enabled === true),
    },
    {
        name: 'switch_bench_reboot',
        description:
            "REBOOTS THE CONSOLE: Sphaira's bench channel restarts it into the payload (hekate). Unsaved state on the console is lost. Only the payload target exists.",
        inputSchema: schema({ host: HOST }),
        readOnly: false,
        destructive: true,
        handler: (args) => benchReboot(bench(args)),
    },
    {
        name: 'switch_bench_export',
        description:
            "Export one title through Sphaira's USB export without touching the console: first starts the host's export job into folder (as switch_usb_export), then sends EXPORT over the bench channel. If the console refuses, the job is stopped. what: all, application, patch, addon or datapatch. Returns the job id and the console's reply; follow with usb_job. Only the user's own backups.",
        inputSchema: schema(
            {
                host: HOST,
                title_id: { type: 'string', description: '16 hex characters, from switch_bench_titles' },
                what: { type: 'string', enum: EXPORT_WHAT },
                folder: { type: 'string', description: 'absolute existing host directory' },
                wait_seconds: { type: 'integer', minimum: 1 },
            },
            ['title_id', 'folder'],
        ),
        readOnly: false,
        handler: (args) =>
            benchExport(bench(args), {
                titleId: String(args.title_id),
                what: text(args.what) ?? 'application',
                folder: String(args.folder),
                waitSeconds: seconds(args),
            }),
    },
    {
        name: 'switch_bench_install',
        description:
            "Install files through Sphaira's USB install without touching the console: sends INSTALL usb over the bench channel (opens the USB install screen), then starts the host's install job (as switch_usb_install). Paths are checked before the screen is opened. Follow with usb_job.",
        inputSchema: schema(
            {
                host: HOST,
                paths: {
                    type: 'array',
                    items: { type: 'string' },
                    minItems: 1,
                    description: 'absolute host paths of files or folders',
                },
                wait_seconds: { type: 'integer', minimum: 1 },
            },
            ['paths'],
        ),
        readOnly: false,
        handler: (args) =>
            benchInstall(bench(args), { paths: texts(args.paths), waitSeconds: seconds(args) }),
    },
];
