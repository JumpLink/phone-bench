// Reading a phone into a new snapshot directory.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
    BackupError,
    COUNTS_SCRIPT,
    ENABLED_UNITS_COMMAND,
    HOME_EXCLUDES,
    KNOWN_SOURCES,
    POLICY_COMMAND,
    SYSTEM_TAR_SCRIPT,
    _,
    flatpakListCommand,
    fmt,
    homeSizeCommand,
    homeTarCommand,
    parseCounts,
    parsePolicy,
    sourceOf,
    splitPackages,
} from '@phone-bench/core';
import type { PackageSources } from '@phone-bench/core';

import { writePrivate } from '../private-files.js';
import type { Phone } from './phone.js';
import { writeJson, writeManifest } from './store.js';
import type { FlatpakApp } from './store.js';

/** The room a snapshot leaves on the host's disk. */
const FREE_MARGIN = 2 * 1024 ** 3;

const mebibytes = (bytes: number): number => Math.floor(bytes / 1024 ** 2);

export interface SnapshotOptions {
    readonly excludes?: readonly string[];
    readonly sources?: PackageSources;
}

/** What a snapshot reports. */
export interface SnapshotRecord {
    readonly path: string;
    readonly files: number;
    readonly counts: Readonly<Record<string, number>>;
    readonly flatpaks: number;
    readonly units: number;
    readonly apt: number;
    readonly outside: number;
    readonly outside_without_source: readonly string[];
}

/** The steps, for a dry run. */
export function planSnapshot(device: string, path: string, excludes = HOME_EXCLUDES): string[] {
    return [
        fmt(_('lease {device} while the phone is read'), { device }),
        _('hold a sleep inhibitor on the phone'),
        fmt(_("check the free space at {path} against the home directory's size"), { path }),
        fmt(_('home.tar: the home directory without {excludes}'), { excludes: excludes.join(', ') }),
        _('system.tar: connections, host keys, pairings, accounts, apt configuration (sudo)'),
        _(
            "packages.json: dpkg packages split into apt-offered and outside apt, with each outside package's source",
        ),
        _('flatpaks.json, units.txt: Flatpaks and enabled systemd user units'),
        _('counts.txt: per-group file counts (sudo)'),
        _('MANIFEST.sha256 over every file'),
    ];
}

function freeBytes(directory: string): number {
    return Gio.File.new_for_path(directory)
        .query_filesystem_info(Gio.FILE_ATTRIBUTE_FILESYSTEM_FREE, null)
        .get_attribute_uint64(Gio.FILE_ATTRIBUTE_FILESYSTEM_FREE);
}

function requireRoom(phone: Phone, target: string, home: string, excludes: readonly string[]): void {
    const answer = phone.ssh(homeSizeCommand(home, excludes), { what: _('measuring the home directory') });
    const need = Number.parseInt(answer, 10);
    if (Number.isNaN(need))
        throw new BackupError(_('the phone did not report the size of its home directory'));
    const free = freeBytes(dirname(target));
    phone.say(
        fmt(_('snapshot: {need} MiB to copy, {free} MiB free'), {
            need: mebibytes(need),
            free: mebibytes(free),
        }),
    );
    if (need + FREE_MARGIN > free) {
        throw new BackupError(_('the snapshot does not fit: it needs the home size plus 2 GiB free'));
    }
}

/** Reads the phone into the new directory `target`. */
export async function takeSnapshot(
    phone: Phone,
    target: string,
    { excludes = HOME_EXCLUDES, sources = KNOWN_SOURCES }: SnapshotOptions = {},
): Promise<SnapshotRecord> {
    const { say } = phone;
    if (existsSync(target)) {
        throw new BackupError(
            fmt(_('{path} exists already; a snapshot goes into a new directory'), { path: target }),
        );
    }
    const parent = dirname(target);
    if (!existsSync(parent) || !statSync(parent).isDirectory()) {
        throw new BackupError(fmt(_('{path} is not a directory'), { path: parent }));
    }
    const home = phone.home();
    requireRoom(phone, target, home, excludes);
    mkdirSync(target, { mode: 0o700 });
    const created = GLib.DateTime.new_now_local().format('%Y-%m-%dT%H:%M:%S%z');

    await phone.withInhibitor('phone-bench snapshot', () => {
        say('snapshot: home.tar');
        phone.ssh(homeTarCommand(home, excludes), {
            what: _('tar of the home directory'),
            stdoutPath: join(target, 'home.tar'),
        });
        say('snapshot: system.tar');
        phone.sudo(SYSTEM_TAR_SCRIPT, {
            what: _('tar of the system files'),
            stdoutPath: join(target, 'system.tar'),
        });
    });

    say(_('snapshot: packages'));
    const installed = phone.installedPackages();
    const policy = parsePolicy(phone.ssh(POLICY_COMMAND, { what: 'apt-cache policy' }));
    const split = splitPackages(installed, policy);
    const outside = split.outside.map((pkg) => ({ ...pkg, source: sourceOf(sources, pkg.name) ?? null }));
    writeJson(join(target, 'packages.json'), { apt: split.apt, outside });
    const flatpaks = listFlatpaks(phone);
    writeJson(join(target, 'flatpaks.json'), flatpaks);
    const units = phone
        .ssh(ENABLED_UNITS_COMMAND, { what: 'systemctl --user' })
        .split('\n')
        .map((line) => line.trim().split(/\s+/)[0] as string)
        .filter(Boolean);
    writePrivate(join(target, 'units.txt'), units.map((unit) => `${unit}\n`).join(''));
    const counts = parseCounts(countFiles(phone, home, excludes));
    const lines = Object.entries(counts).map(([name, count]) => `${name} ${count}\n`);
    writePrivate(join(target, 'counts.txt'), lines.join(''));
    const packages = {
        apt: split.apt.length,
        outside: outside.length,
        outside_without_source: outside.filter((pkg) => pkg.source === null).map((pkg) => pkg.name),
    };
    writeJson(join(target, 'snapshot.json'), { created, home, excludes, packages });
    const files = writeManifest(target);
    say(fmt(_('snapshot: {files} files in the manifest'), { files }));
    return { path: target, files, counts, flatpaks: flatpaks.length, units: units.length, ...packages };
}

function listFlatpaks(phone: Phone): FlatpakApp[] {
    return phone
        .ssh(flatpakListCommand('installation,origin,application,branch'), { what: 'flatpak list' })
        .split('\n')
        .map((line) => line.split('\t'))
        .filter((fields) => fields.length === 4)
        .map(([installation, origin, application, branch]) => ({
            installation: installation as string,
            origin: origin as string,
            application: application as string,
            branch: branch as string,
        }));
}

/** Counts the files of each group on the phone, as root. */
export function countFiles(phone: Phone, home: string, excludes: readonly string[]): string {
    return phone.sudo(COUNTS_SCRIPT, {
        what: _('counting files'),
        args: ['/', home],
        env: { EXCLUDE_LIST: excludes.join('\n') },
    });
}
