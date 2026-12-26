// adb: its server, and what `adb devices -l` says.
//
// THE SERVER. Every adb command starts a server that stays and holds the USB
// interface of each phone. The bench ends the one it started, and never one
// that ran before. It also leaves it alone while any device is leased:
// another run may use it by then, and a sideload would be cut off.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { InstallError, _ } from '@phone-bench/core';

import type { ProgramOptions, ProgramResult } from '../program.js';
import type { SystemsSeams } from './seams.js';

/** Whether an adb server listens. A server at another address is never ours. */
export function adbServerRunning(): Promise<boolean> {
    if (GLib.getenv('ADB_SERVER_SOCKET') || GLib.getenv('ANDROID_ADB_SERVER_ADDRESS')) {
        return Promise.resolve(true);
    }
    const port = Number(GLib.getenv('ANDROID_ADB_SERVER_PORT') || 5037);
    const client = new Gio.SocketClient({ timeout: 2, enable_proxy: false });
    return new Promise((resolve) => {
        client.connect_to_host_async('127.0.0.1', port, null, (_source, result) => {
            try {
                client.connect_to_host_finish(result).close(null);
                resolve(true);
            } catch {
                resolve(false);
            }
        });
    });
}

/** The public key of adb on this computer, one line. adb makes it when it runs for the first time. */
export function adbPublicKey(): string {
    const directory = GLib.getenv('ANDROID_USER_HOME') || join(GLib.get_home_dir(), '.android');
    const path = join(directory, 'adbkey.pub');
    if (!existsSync(path)) {
        throw new InstallError(_('adb has no key on this computer yet; run "adb devices" once'));
    }
    return readFileSync(path, 'utf8').trim();
}

export class AdbServer {
    private users = 0;
    private ours = false;

    constructor(private readonly seams: Pick<SystemsSeams, 'run' | 'adbServerRunning' | 'anyLeaseHeld'>) {}

    /** Runs `work`, then ends the server if a command in here started it. */
    async session<T>(work: () => Promise<T>): Promise<T> {
        this.users += 1;
        try {
            return await work();
        } finally {
            this.users -= 1;
            if (this.users === 0 && this.ours) {
                this.ours = false;
                if (!this.seams.anyLeaseHeld()) {
                    await this.seams.run(['adb', 'kill-server'], { timeoutMs: 10_000 });
                }
            }
        }
    }

    /** One adb command; only inside a `session`. */
    async run(args: readonly string[], options: ProgramOptions): Promise<ProgramResult> {
        if (!this.ours && !(await this.seams.adbServerRunning())) this.ours = true;
        return this.seams.run(['adb', ...args], options);
    }
}

/** One line of `adb devices -l`. */
export interface AdbDevice {
    readonly serial: string;
    /** `device`, `recovery`, `sideload`, `unauthorized`, `no permissions` … */
    readonly state: string;
    /** The sysfs port, when adb names it. */
    readonly port?: string;
    /** `ro.product.device`; a recovery that waits for a sideload has no shell but says this. */
    readonly device?: string;
}

const STATES =
    /\s(device|recovery|rescue|sideload|bootloader|unauthorized|authorizing|connecting|offline|no permissions|host)\b/;

export function parseAdbDevices(stdout: string): AdbDevice[] {
    const devices: AdbDevice[] = [];
    for (const line of stdout.split('\n')) {
        if (line.startsWith('*') || line.startsWith('List of')) continue;
        const state = STATES.exec(line);
        if (state === null) continue;
        const rest = line.slice(state.index);
        const port = /\susb:(\d+-[\d.]+)/.exec(rest)?.[1];
        const device = /\sdevice:(\S+)/.exec(rest)?.[1];
        devices.push({
            serial: line.slice(0, state.index).trim(),
            state: state[1] as string,
            ...(port !== undefined && { port }),
            ...(device !== undefined && { device }),
        });
    }
    return devices;
}

/** The `[name]: [value]` lines of `getprop`. */
export function parseGetprop(stdout: string): ReadonlyMap<string, string> {
    const found = new Map<string, string>();
    for (const [, name, value] of stdout.matchAll(/^\[([^\]]+)\]: \[(.*)\]\r?$/gm)) {
        if (name !== undefined && value !== undefined && value !== '') found.set(name, value);
    }
    return found;
}
