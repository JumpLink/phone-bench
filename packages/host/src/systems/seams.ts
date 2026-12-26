// Where the systems code leaves the process: programs, the network, the
// clock, the bus and the disk. A test passes its own; the defaults are real.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import { join } from 'node:path';

import { PHONE_MODELS, PINNED_KEYS, PROVIDERS } from '@phone-bench/core';
import type { PhoneModel, PinnedKeyData, SystemProvider } from '@phone-bench/core';

import { httpStream } from '../http.js';
import { defaultKnownHostsDirectory } from '../linux/known-hosts.js';
import { anyLeaseHeld, leaseHolder, withLease } from '../lease.js';
import { cacheDir, dataDir } from '../private-files.js';
import { holdProgram, runProgramAsync } from '../program.js';
import { SYSFS_USB } from '../sysfs-usb.js';
import { AdbServer, adbPublicKey, adbServerRunning } from './adb.js';

export interface Clock {
    /** Milliseconds; only differences count. */
    now(): number;
    sleep(ms: number): Promise<void>;
}

export interface SystemsSeams {
    readonly run: typeof runProgramAsync;
    /** One GET without following a redirect. */
    readonly http: typeof httpStream;
    readonly clock: Clock;
    readonly sysfsRoot: string;
    /** `/sys/class`: the batteries and USB-C ports of this computer. */
    readonly classRoot: string;
    readonly providers: readonly SystemProvider[];
    readonly models: readonly PhoneModel[];
    readonly keys: Readonly<Record<string, PinnedKeyData>>;
    /** Downloads and indexes. It can be deleted whenever no install runs. */
    readonly cacheRoot: string;
    /** The records of the installs. */
    readonly recordsRoot: string;
    /** The backups of phones: private, and never deleted by the bench. */
    readonly backupsRoot: string;
    /** The captures: drivers, firmware and hardware facts of phones. */
    readonly capturesRoot: string;
    /** The tries of boot images, with the kept logs. */
    readonly triesRoot: string;
    /** The host keys of phones the bench reached over SSH. */
    readonly knownHostsRoot: string;
    /** How much the checked downloads may take together. */
    readonly cacheLimitBytes: number;
    readonly freeBytes: (path: string) => number;
    readonly hold: typeof holdProgram;
    readonly lease: typeof withLease;
    readonly leaseHolder: typeof leaseHolder;
    readonly anyLeaseHeld: typeof anyLeaseHeld;
    readonly adbServerRunning: () => Promise<boolean>;
    /** The public key an opened recovery lets in. */
    readonly adbKey: () => string;
}

/** The seams and the adb server all parts of one backend share. */
export interface SystemsContext extends SystemsSeams {
    readonly adb: AdbServer;
}

export const realClock: Clock = {
    now: () => GLib.get_monotonic_time() / 1000,
    sleep: (ms) =>
        new Promise((resolve) => {
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                resolve();
                return GLib.SOURCE_REMOVE;
            });
        }),
};

function freeBytes(path: string): number {
    const attribute = Gio.FILE_ATTRIBUTE_FILESYSTEM_FREE;
    return Number(
        Gio.File.new_for_path(path).query_filesystem_info(attribute, null).get_attribute_uint64(attribute),
    );
}

export function systemsContext(seams: Partial<SystemsSeams> = {}): SystemsContext {
    const all: SystemsSeams = {
        run: runProgramAsync,
        http: httpStream,
        clock: realClock,
        sysfsRoot: SYSFS_USB,
        classRoot: '/sys/class',
        providers: PROVIDERS,
        models: PHONE_MODELS,
        keys: PINNED_KEYS,
        cacheRoot: join(cacheDir(), 'systems'),
        recordsRoot: join(dataDir(), 'systems', 'records'),
        backupsRoot: join(dataDir(), 'systems', 'backups'),
        capturesRoot: join(dataDir(), 'systems', 'captures'),
        triesRoot: join(dataDir(), 'systems', 'tries'),
        knownHostsRoot: defaultKnownHostsDirectory(),
        cacheLimitBytes: 12 * 1024 ** 3,
        freeBytes,
        hold: holdProgram,
        lease: withLease,
        leaseHolder,
        anyLeaseHeld,
        adbServerRunning,
        adbKey: adbPublicKey,
        ...seams,
    };
    return { ...all, adb: new AdbServer(all) };
}

/** The message of whatever was thrown; a GLib error is no `Error` everywhere. */
export const messageOf = (error: unknown): string =>
    (error as { message?: string } | null | undefined)?.message ?? String(error);
