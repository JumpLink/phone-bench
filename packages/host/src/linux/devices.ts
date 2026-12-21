// The Linux phones the MCP tools may reach, as their owner wrote them down.
//
// WHY A FILE AND NOT TOOL ARGUMENTS. An agent that read hostile text could
// name any host and any file of mode 600 and send that file there as the
// sudo password. The tools take only the device name; where the phone is and
// which files hold its passwords come from a file only its owner can change.

import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { BackupError, _, fmt, isFingerprint, isSshHost } from '@phone-bench/core';

import { configDir } from '../private-files.js';

/** `~/.config/phone-bench/linux-phones.json`. */
export const defaultLinuxDevicesFile = (): string => join(configDir(), 'linux-phones.json');

/** One phone: its ssh target and the host files with its passwords. */
export interface LinuxDevice {
    readonly host: string;
    readonly sudo_password_file?: string;
    readonly old_password_file?: string;
    readonly new_password_file?: string;
    /** The `SHA256:` fingerprint the owner read on the phone; an MCP caller can only accept a key with it. */
    readonly host_key_fingerprint?: string;
}

const FILES = ['sudo_password_file', 'old_password_file', 'new_password_file'] as const;

/** The entry of `device`; a file others may change, or a bad entry, is an error. */
export function linuxDevice(device: string, path: string = defaultLinuxDevicesFile()): LinuxDevice {
    const example = '{"<device>": {"host": "user@phone.local", "sudo_password_file": "/abs/path"}}';
    let info;
    try {
        info = lstatSync(path);
    } catch {
        throw new BackupError(
            fmt(_('{path} is missing; the MCP tools take a Linux phone from it: {example}'), {
                path,
                example,
            }),
        );
    }
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0) {
        throw new BackupError(
            fmt(_('{path} must be a regular file of yours that nobody else can change'), { path }),
        );
    }
    let all: unknown;
    try {
        all = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
        throw new BackupError(fmt(_('cannot read {path}: {error}'), { path, error: String(error) }));
    }
    const entry =
        typeof all === 'object' && all !== null && Object.hasOwn(all, device)
            ? (all as Record<string, unknown>)[device]
            : undefined;
    if (typeof entry !== 'object' || entry === null) {
        throw new BackupError(fmt(_('{device} is not in {path}: {example}'), { device, path, example }));
    }
    const fields = entry as Record<string, unknown>;
    if (typeof fields.host !== 'string' || !isSshHost(fields.host)) {
        throw new BackupError(fmt(_('{device} in {path} has no usable host'), { device, path }));
    }
    const found: Record<string, string> = { host: fields.host };
    for (const name of FILES) {
        const value = fields[name];
        if (value === undefined) continue;
        if (typeof value !== 'string' || !value.startsWith('/')) {
            throw new BackupError(
                fmt(_('{device} in {path}: {name} must be an absolute path'), { device, path, name }),
            );
        }
        found[name] = value;
    }
    const fingerprint = fields.host_key_fingerprint;
    if (fingerprint !== undefined) {
        if (typeof fingerprint !== 'string' || !isFingerprint(fingerprint)) {
            throw new BackupError(
                fmt(_('{device} in {path}: host_key_fingerprint reads SHA256: and 43 characters'), {
                    device,
                    path,
                }),
            );
        }
        found.host_key_fingerprint = fingerprint;
    }
    return found as unknown as LinuxDevice;
}
