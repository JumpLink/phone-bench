// The backup of a Linux phone: `linux-snapshot`, `linux-restore`, `linux-keyring`.

import type { CommandModule } from 'yargs';

import { _, fmt } from '@phone-bench/core';
import type { CountRow } from '@phone-bench/core';
import { linuxParams, runLinux } from '@phone-bench/host';
import type { LinuxRecord, LinuxRequest } from '@phone-bench/host';

import { command, emit, jsonOption } from '../command.js';
import { EXIT } from '../exit.js';

function countLine({ name, before, after, ok }: CountRow): string {
    const cells = [name.padEnd(16), String(before).padStart(8), String(after ?? '-').padStart(8)];
    return [...cells, ok ? 'ok' : 'SHORT'].join(' ');
}

/** The record as a person reads it. */
export function linuxText(record: LinuxRecord): string {
    if (record.dry_run) {
        const steps = (record.plan ?? []).map((step) => `  - ${step}`);
        return [fmt(_('Plan for {action}:'), { action: record.action }), ...steps].join('\n');
    }
    const { compare, ...rest } = record;
    const rows = (compare as { rows: readonly CountRow[] } | undefined)?.rows ?? [];
    return [JSON.stringify(rest, null, 2), ...rows.map(countLine)].join('\n');
}

async function run(request: LinuxRequest, json: boolean): Promise<number> {
    const say = json ? undefined : (text: string): void => console.log(text);
    const record = await runLinux(linuxParams(request), { say });
    emit(record, json, linuxText);
    return record.ok === false ? EXIT.readOnly : EXIT.ok;
}

const phoneOptions = {
    json: jsonOption(),
    host: {
        type: 'string',
        demandOption: true,
        describe: _('ssh target, for example user@phone.local'),
    },
    device: {
        type: 'string',
        demandOption: true,
        describe: _('lease name of the phone, for example fajita'),
    },
    'sudo-password-file': {
        type: 'string',
        describe: _("file with the phone user's sudo password (default: $SUDO_PW_FILE)"),
    },
    sources: { type: 'string', describe: _('JSON map: package name to its download source') },
    'accept-new-host-key': {
        type: 'boolean',
        default: false,
        describe: _("forget the phone's stored SSH host key and store the one it shows (after a reinstall)"),
    },
    'host-key-fingerprint': {
        type: 'string',
        describe: _(
            'with --accept-new-host-key: the SHA256: fingerprint read on the phone; another key is refused',
        ),
    },
    'dry-run': {
        type: 'boolean',
        default: false,
        describe: _('show the plan without touching the phone'),
    },
} as const;
const pathPositional = {
    path: {
        type: 'string',
        demandOption: true,
        describe: _('absolute path of the snapshot directory'),
    },
} as const;

/** The parameters every action takes from the command line. */
const common = (args: {
    host: string;
    device: string;
    sudoPasswordFile?: string;
    sources?: string;
    dryRun: boolean;
    acceptNewHostKey: boolean;
    hostKeyFingerprint?: string;
}) => ({
    host: args.host,
    device: args.device,
    dry_run: args.dryRun,
    sudo_password_file: args.sudoPasswordFile,
    sources_file: args.sources,
    accept_new_host_key: args.acceptNewHostKey || undefined,
    host_key_fingerprint: args.hostKeyFingerprint,
});

export const linuxCommands: readonly CommandModule[] = [
    command({
        name: 'linux-snapshot <path>',
        describe: _('back up a Debian-based Linux phone over SSH into a new directory'),
        positionals: pathPositional,
        options: phoneOptions,
        run: (args) => run({ ...common(args), action: 'snapshot', path: args.path }, args.json),
    }),
    command({
        name: 'linux-restore <path>',
        describe: _('restore a snapshot onto a fresh install of a Linux phone over SSH'),
        positionals: pathPositional,
        options: {
            ...phoneOptions,
            // yargs reads `--no-verify` as `verify: false`.
            verify: {
                type: 'boolean',
                default: true,
                describe: _('check MANIFEST.sha256 first; --no-verify skips it'),
            },
            'allow-unverified-packages': {
                type: 'boolean',
                default: false,
                describe: _('install a deb from outside apt even when no checksum vouches for it'),
            },
        },
        run: (args) =>
            run(
                {
                    ...common(args),
                    action: 'restore',
                    path: args.path,
                    no_verify: !args.verify,
                    allow_unverified_packages: args.allowUnverifiedPackages || undefined,
                },
                args.json,
            ),
    }),
    command({
        name: 'linux-keyring',
        describe: _('rekey a restored login keyring to the new password through the running daemon'),
        options: {
            ...phoneOptions,
            'old-password-file': {
                type: 'string',
                demandOption: true,
                describe: _('file with the old login password'),
            },
            'new-password-file': {
                type: 'string',
                describe: _('file with the new password (default: the sudo password file)'),
            },
        },
        run: (args) =>
            run(
                {
                    ...common(args),
                    action: 'keyring',
                    old_password_file: args.oldPasswordFile,
                    new_password_file: args.newPasswordFile,
                },
                args.json,
            ),
    }),
];
