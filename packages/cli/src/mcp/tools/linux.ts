// The backup of a Linux phone. Snapshot and restore are jobs; sd_job follows
// them. A tool takes only the device: its host and password files come from
// ~/.config/phone-bench/linux-phones.json, which the owner writes. A caller
// never names a host or a password file.

import { BackupError } from '@phone-bench/core';
import { linuxDevice, linuxParams, runLinux, startLinuxJob } from '@phone-bench/host';
import type { LinuxAction, LinuxDevice, LinuxParams } from '@phone-bench/host';

import { optionalText, schema } from '../tool.js';
import type { Tool } from '../tool.js';

const PHONE = {
    device: {
        type: 'string',
        description:
            'lease name of the phone, e.g. fajita; its host and password files come from ~/.config/phone-bench/linux-phones.json',
    },
    path: {
        type: 'string',
        description: 'absolute host path of the snapshot directory (new for linux_snapshot)',
    },
    sources_file: { type: 'string', description: 'JSON map: package name to its download source' },
    dry_run: { type: 'boolean' },
    accept_new_host_key: {
        type: 'boolean',
        description:
            "store the phone's SSH host key in place of the stored one, for a new or reinstalled phone; only a key with the host_key_fingerprint the owner wrote for the device in linux-phones.json. Without it an unknown or changed key is refused.",
    },
};

function params(action: LinuxAction, args: Record<string, unknown>): LinuxParams {
    const device = optionalText(args.device);
    const entry: Partial<LinuxDevice> = device === undefined ? {} : linuxDevice(device);
    const { host_key_fingerprint, ...own } = entry;
    const accept = args.accept_new_host_key === true;
    // A caller misled by text it read must neither drop the pin nor choose the
    // key: the fingerprint comes from the owner's file only.
    if (accept && host_key_fingerprint === undefined) {
        throw new BackupError(
            'accept_new_host_key needs the host_key_fingerprint the owner wrote for the device in linux-phones.json',
        );
    }
    return linuxParams({
        action,
        ...own,
        device,
        path: optionalText(args.path),
        dry_run: args.dry_run === true || undefined,
        no_verify: args.no_verify === true || undefined,
        sources_file: optionalText(args.sources_file),
        confirm: optionalText(args.confirm),
        accept_new_host_key: accept || undefined,
        host_key_fingerprint: accept ? host_key_fingerprint : undefined,
        // An agent never trusts a host key on first use: a person reads it on the phone.
        strict_host_key: true,
    });
}

export const linuxTools: readonly Tool[] = [
    {
        name: 'linux_snapshot',
        description:
            "Back up a Debian-based Linux phone over SSH (key auth) into a new host directory, as a background job (follow it with sd_job): home.tar without caches, system.tar (connections, host keys, pairings), packages.json with the dpkg list split into packages an apt source offers and packages from outside apt (each with its recorded source), Flatpaks, enabled user units, per-group file counts, MANIFEST.sha256. Holds a sleep inhibitor on the phone and the device lease. The phone's SSH host key must already be stored in phone-bench's own known_hosts for the device; a phone not yet known needs accept_new_host_key and the host_key_fingerprint its owner read on it and wrote into linux-phones.json. An unknown or changed key is refused. The phone's host and sudo password file come from ~/.config/phone-bench/linux-phones.json under the device name; the password (one line, file mode 600) goes to sudo's stdin only. dry_run prints the plan.",
        inputSchema: schema(
            {
                device: PHONE.device,
                path: PHONE.path,
                sources_file: PHONE.sources_file,
                accept_new_host_key: PHONE.accept_new_host_key,
                dry_run: PHONE.dry_run,
            },
            ['device', 'path'],
        ),
        readOnly: false,
        handler: (args) => startLinuxJob(params('snapshot', args)),
    },
    {
        name: 'linux_restore',
        description:
            'OVERWRITES FILES, HOST KEYS AND PACKAGES ON THE PHONE. Run it with dry_run first: that returns the plan and a confirm text, which the real run needs. Restore a linux_snapshot onto a freshly installed phone, as a background job (follow it with sd_job): manifest check, home and system files under a sleep inhibitor, apt packages, outside-apt packages from their recorded source (installed only when a pinned or published SHA-256 matches, over https unless pinned; an entry in sources_file wins over the recorded source), Flatpaks, user units, then the counts compared with the snapshot. The host keys the snapshot puts back are added to known_hosts. A freshly installed phone shows a new host key: its owner writes the new host_key_fingerprint into linux-phones.json, then pass accept_new_host_key. Log out and in afterwards, then run linux_keyring.',
        inputSchema: schema(
            {
                device: PHONE.device,
                path: PHONE.path,
                sources_file: PHONE.sources_file,
                accept_new_host_key: PHONE.accept_new_host_key,
                dry_run: PHONE.dry_run,
                no_verify: { type: 'boolean', description: 'skip the manifest check' },
                confirm: {
                    type: 'string',
                    description:
                        'required unless dry_run: the confirm text a dry run of this snapshot onto this device returned',
                },
            },
            ['device', 'path'],
        ),
        readOnly: false,
        destructive: true,
        handler: (args) => startLinuxJob(params('restore', args)),
    },
    {
        name: 'linux_keyring',
        description:
            'Rekey the restored login keyring (home.tar carries it as atollrestored.keyring) from the old to the new password through the running gnome-keyring-daemon, then replace login.keyring. Never restarts the daemon and never unlocks it; the user must be logged in on the phone. The host and the password files (old_password_file, new_password_file, default the sudo password file) come from ~/.config/phone-bench/linux-phones.json under the device name.',
        inputSchema: schema(
            {
                device: PHONE.device,
                accept_new_host_key: PHONE.accept_new_host_key,
                dry_run: PHONE.dry_run,
            },
            ['device'],
        ),
        readOnly: false,
        destructive: true,
        handler: (args) => runLinux(params('keyring', args)),
    },
];
