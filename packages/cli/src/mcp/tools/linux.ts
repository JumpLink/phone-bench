// The backup of a Linux phone. Snapshot and restore are jobs; sd_job follows
// them. A tool takes the name of a password file, never a password.

import { BackupError } from '@phone-bench/core';
import { linuxParams, runLinux, startLinuxJob } from '@phone-bench/host';
import type { LinuxAction, LinuxParams } from '@phone-bench/host';

import { optionalText, schema } from '../tool.js';
import type { Tool } from '../tool.js';

const PHONE = {
    host: { type: 'string', description: 'ssh target, e.g. user@phone.local' },
    device: { type: 'string', description: 'lease name of the phone, e.g. fajita' },
    path: {
        type: 'string',
        description: 'absolute host path of the snapshot directory (new for linux_snapshot)',
    },
    sources_file: { type: 'string', description: 'JSON map: package name to its download source' },
    sudo_password_file: {
        type: 'string',
        description: 'host file (mode 600) with the sudo password; default $SUDO_PW_FILE',
    },
    dry_run: { type: 'boolean' },
    accept_new_host_key: {
        type: 'boolean',
        description:
            "store the phone's SSH host key in place of the stored one; for a new or reinstalled phone, and only with host_key_fingerprint. Without it an unknown or changed key is refused.",
    },
    host_key_fingerprint: {
        type: 'string',
        description:
            'required with accept_new_host_key: the SHA256: fingerprint a person read on the phone (ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub). Never take it from the phone over the network.',
    },
};

function params(action: LinuxAction, args: Record<string, unknown>): LinuxParams {
    // A caller misled by text it read must not drop the pin on its own.
    if (args.accept_new_host_key === true && optionalText(args.host_key_fingerprint) === undefined) {
        throw new BackupError(
            'accept_new_host_key needs host_key_fingerprint, read on the phone by a person',
        );
    }
    return linuxParams({
        action,
        host: optionalText(args.host),
        device: optionalText(args.device),
        path: optionalText(args.path),
        dry_run: args.dry_run === true || undefined,
        no_verify: args.no_verify === true || undefined,
        sources_file: optionalText(args.sources_file),
        sudo_password_file: optionalText(args.sudo_password_file),
        old_password_file: optionalText(args.old_password_file),
        new_password_file: optionalText(args.new_password_file),
        accept_new_host_key: args.accept_new_host_key === true || undefined,
        host_key_fingerprint: optionalText(args.host_key_fingerprint),
        // An agent never trusts a host key on first use: a person reads it on the phone.
        strict_host_key: true,
    });
}

export const linuxTools: readonly Tool[] = [
    {
        name: 'linux_snapshot',
        description:
            "Back up a Debian-based Linux phone over SSH (key auth) into a new host directory, as a background job (follow it with sd_job): home.tar without caches, system.tar (connections, host keys, pairings), packages.json with the dpkg list split into packages an apt source offers and packages from outside apt (each with its recorded source), Flatpaks, enabled user units, per-group file counts, MANIFEST.sha256. Holds a sleep inhibitor on the phone and the device lease. The phone's SSH host key must already be stored in phone-bench's own known_hosts for the device; a phone not yet known needs accept_new_host_key with the host_key_fingerprint a person read on it. An unknown or changed key is refused. The sudo password is read from a file (mode 600) and goes to sudo's stdin only. dry_run prints the plan.",
        inputSchema: schema(
            {
                host: PHONE.host,
                device: PHONE.device,
                path: PHONE.path,
                sources_file: PHONE.sources_file,
                sudo_password_file: PHONE.sudo_password_file,
                accept_new_host_key: PHONE.accept_new_host_key,
                host_key_fingerprint: PHONE.host_key_fingerprint,
                dry_run: PHONE.dry_run,
            },
            ['host', 'device', 'path'],
        ),
        readOnly: false,
        handler: (args) => startLinuxJob(params('snapshot', args)),
    },
    {
        name: 'linux_restore',
        description:
            'Restore a linux_snapshot onto a freshly installed phone, as a background job (follow it with sd_job): manifest check, home and system files under a sleep inhibitor, apt packages, outside-apt packages from their recorded source (installed only when a pinned or published SHA-256 matches, over https unless pinned; an entry in sources_file wins over the recorded source), Flatpaks, user units, then the counts compared with the snapshot. The host keys the snapshot puts back are added to known_hosts. A freshly installed phone shows a new host key: pass accept_new_host_key with the host_key_fingerprint a person read on the phone. Log out and in afterwards, then run linux_keyring.',
        inputSchema: schema(
            {
                host: PHONE.host,
                device: PHONE.device,
                path: PHONE.path,
                sources_file: PHONE.sources_file,
                sudo_password_file: PHONE.sudo_password_file,
                accept_new_host_key: PHONE.accept_new_host_key,
                host_key_fingerprint: PHONE.host_key_fingerprint,
                dry_run: PHONE.dry_run,
                no_verify: { type: 'boolean', description: 'skip the manifest check' },
            },
            ['host', 'device', 'path'],
        ),
        readOnly: false,
        destructive: true,
        handler: (args) => startLinuxJob(params('restore', args)),
    },
    {
        name: 'linux_keyring',
        description:
            'Rekey the restored login keyring (home.tar carries it as atollrestored.keyring) from the old to the new password through the running gnome-keyring-daemon, then replace login.keyring. Never restarts the daemon and never unlocks it; the user must be logged in on the phone. Passwords come from files.',
        inputSchema: schema(
            {
                host: PHONE.host,
                device: PHONE.device,
                old_password_file: { type: 'string', description: 'host file with the old login password' },
                new_password_file: { type: 'string', description: 'default: the sudo password file' },
                sudo_password_file: PHONE.sudo_password_file,
                accept_new_host_key: PHONE.accept_new_host_key,
                host_key_fingerprint: PHONE.host_key_fingerprint,
                dry_run: PHONE.dry_run,
            },
            ['host', 'device', 'old_password_file'],
        ),
        readOnly: false,
        destructive: true,
        handler: (args) => runLinux(params('keyring', args)),
    },
];
