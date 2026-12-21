// The console's address, given once and kept.
//
// `~/.config/phone-bench/switch-remote.json` holds `host` and, for a bench
// channel on another port, `bench_port`. Nothing here scans the network.

import Gio from 'gi://Gio';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { BENCH_PORT, SwitchRemoteError, _, fmt } from '@phone-bench/core';

import { configDir, writePrivate } from '../private-files.js';

const LABEL = /^(?!-)[A-Za-z0-9-]{1,63}(?<!-)$/;

/** The address in its usual form; refuses everything that is no IP address and no host name. */
export function validateHost(host: unknown): string {
    const text = String(host ?? '').trim();
    if (text === '' || text.length > 253) {
        throw new SwitchRemoteError(_('host must be an IPv4 or IPv6 address or a host name'));
    }
    const address = Gio.InetAddress.new_from_string(text) as Gio.InetAddress | null;
    if (address !== null) return address.to_string();
    const labels = text.replace(/\.+$/, '').split('.');
    if (!labels.every((label) => LABEL.test(label)) || /^\d+$/.test(labels[labels.length - 1] as string)) {
        throw new SwitchRemoteError(
            fmt(_('not an IP address or host name: {host}'), { host: JSON.stringify(text) }),
        );
    }
    return text;
}

export const consoleConfigPath = (): string => join(configDir(), 'switch-remote.json');

function readConfig(): Record<string, unknown> {
    try {
        const data: unknown = JSON.parse(readFileSync(consoleConfigPath(), 'utf8'));
        return typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
    } catch {
        return {};
    }
}

export function savedHost(): string | undefined {
    try {
        return validateHost(readConfig().host);
    } catch {
        return undefined;
    }
}

/** Keeps the address, and every other setting in the file. */
export function saveHost(host: string): void {
    writePrivate(consoleConfigPath(), JSON.stringify({ ...readConfig(), host }));
}

/** The host to use, and whether it was just given and so is worth keeping. */
export function resolveHost(host?: string): { host: string; given: boolean } {
    if (host) return { host: validateHost(host), given: true };
    const kept = savedHost();
    if (kept === undefined) {
        throw new SwitchRemoteError(
            _("no console address yet: pass host once, the console's IP on the WLAN"),
        );
    }
    return { host: kept, given: false };
}

export function benchPort(): number {
    const port = readConfig().bench_port;
    return typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536 ? port : BENCH_PORT;
}
