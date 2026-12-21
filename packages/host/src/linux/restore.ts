// Putting a snapshot onto a freshly installed phone.
//
// ONE FAILED PACKAGE DOES NOT STOP THE REST. After the files are back, every
// problem is collected and reported at the end: a person fixes three packages
// by hand, but does not want to unpack the home directory again.

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    BackupError,
    HOST_KEYS_COMMAND,
    KNOWN_SOURCES,
    RESTORE_SYSTEM_SCRIPT,
    _,
    compareCounts,
    downloadDeb,
    enableUnitCommand,
    flatpakInstallation,
    flatpakListCommand,
    fmt,
    homeUntarCommand,
    parseCounts,
    parsePolicy,
    restoreConfirmation,
    sha256Hex,
    shellQuote,
    sourceOf,
} from '@phone-bench/core';
import type { CountRow, FetchBytes, PackageSource, PackageSources } from '@phone-bench/core';

import { writePrivate } from '../private-files.js';
import { trustHostKeys } from './known-hosts.js';
import type { Phone } from './phone.js';
import { countFiles } from './snapshot.js';
import { loadSnapshot, unlistedFiles, verifyManifest, writeRestoredCounts } from './store.js';
import type { FlatpakApp, OutsidePackage, Snapshot } from './store.js';

const APT_CHUNK = 150;
const NONINTERACTIVE = { DEBIAN_FRONTEND: 'noninteractive' };
/** What `mktemp -d` answers: a fresh folder only the phone's user can enter. */
const UPLOAD_DIRECTORY = /^\/tmp\/phone-bench\.[A-Za-z0-9]{6,}$/;

export interface RestoreOptions {
    readonly noVerify?: boolean;
    /** Install a deb from outside apt that no checksum vouches for. */
    readonly allowUnverified?: boolean;
    /** The sources a person passed now; they win over the one the snapshot recorded. */
    readonly ownSources?: PackageSources;
    /** For a package the snapshot recorded no source for. */
    readonly sources?: PackageSources;
    readonly fetch: FetchBytes;
}

interface OutsideResult {
    readonly name: string;
    readonly version: string;
    status: string;
    sha256_verified?: boolean;
}

/** What a restore reports. */
export interface RestoreRecord {
    readonly outside: readonly OutsideResult[];
    readonly flatpaks: readonly { application: string; status: string }[];
    readonly units: Readonly<Record<string, string>>;
    readonly apt: { missing: number; unavailable: readonly string[] };
    /** Host keys from the snapshot added to known_hosts: sshd shows them once it restarts. */
    readonly host_keys_trusted: number;
    readonly compare: { ok: boolean; rows: readonly CountRow[] };
    readonly problems: readonly string[];
    readonly ok: boolean;
    readonly next: string;
}

/** The confirmation of a restore of the snapshot in `path` onto `device`. */
export function restoreConfirmationOf(device: string, path: string): string {
    const manifest = join(path, 'MANIFEST.sha256');
    return restoreConfirmation(device, existsSync(manifest) ? readFileSync(manifest) : new Uint8Array());
}

/** Refuses a restore whose confirmation is not the one its dry run showed. */
export function requireRestoreConfirmation(device: string, path: string, confirm: string | undefined): void {
    if (confirm !== restoreConfirmationOf(device, path)) {
        throw new BackupError(
            _(
                'not confirmed: a restore overwrites files, host keys and packages on the phone; run it as a dry run first and pass the confirm text it returns',
            ),
        );
    }
}

/** The steps, for a dry run. Reads the snapshot, not the phone. */
export function planRestore(
    device: string,
    path: string,
    noVerify = false,
    allowUnverified = false,
): string[] {
    const snapshot = loadSnapshot(path);
    return [
        fmt(_('lease {device} while the phone is written'), { device }),
        noVerify
            ? _('check the snapshot against MANIFEST.sha256 (skipped)')
            : _('check the snapshot against MANIFEST.sha256'),
        _('hold a sleep inhibitor on the phone until the end'),
        _(
            'home.tar into the home directory (login.keyring is placed as atollrestored.keyring for the keyring step)',
        ),
        _('system.tar: connections, host keys, pairings, accounts (sudo, staged, only the known paths)'),
        _('known_hosts: trust the host keys system.tar put back, next to the current one'),
        fmt(_('apt: install the {count} recorded packages the phone lacks and an apt source offers'), {
            count: snapshot.apt.length,
        }),
        ...snapshot.outside.map(({ name, version, source }) =>
            fmt(_('outside apt: {name} {version} from {source}'), {
                name,
                version,
                source: source
                    ? String(source.repo ?? source.url ?? source.type)
                    : _('no recorded source (will be reported)'),
            }),
        ),
        allowUnverified
            ? _('outside apt: a deb without a checksum is installed anyway (allowed)')
            : _('outside apt: a deb is installed only when a pinned or published SHA-256 matches'),
        fmt(_('flatpak: install the {count} recorded apps the phone lacks'), {
            count: snapshot.flatpaks.length,
        }),
        fmt(_('systemd user units: enable the {count} recorded ones'), { count: snapshot.units.length }),
        _('count the groups again and compare with counts.txt'),
    ];
}

/** Puts the snapshot in `directory` onto the phone. */
export async function restoreSnapshot(
    phone: Phone,
    directory: string,
    {
        noVerify = false,
        allowUnverified = false,
        ownSources = {},
        sources = KNOWN_SOURCES,
        fetch,
    }: RestoreOptions,
): Promise<RestoreRecord> {
    const snapshot = loadSnapshot(directory);
    if (!noVerify) {
        const bad = [...verifyManifest(directory), ...unlistedFiles(directory)];
        if (bad.length > 0) {
            throw new BackupError(
                fmt(_('the snapshot does not match its manifest: {names}'), {
                    names: bad.slice(0, 5).join(', '),
                }),
            );
        }
        phone.say(_('restore: manifest ok'));
    }
    const problems: string[] = [];
    const home = phone.home();
    const { after, ...report } = await phone.withInhibitor('phone-bench restore', async () => {
        const host_keys_trusted = restoreFiles(phone, directory, home);
        const packages = phone.installedPackages();
        const installed = new Map(packages.map((pkg) => [pkg.name, pkg.version]));
        const apt = restoreApt(phone, snapshot, installed, problems);
        const outside: OutsideResult[] = [];
        for (const pkg of snapshot.outside) {
            const own = sourceOf(ownSources, pkg.name);
            const pins = new Set(
                [own?.sha256, pkg.source?.sha256]
                    .filter((pin) => pin !== undefined)
                    .map((pin) => String(pin).toLowerCase()),
            );
            if (pins.size > 1) {
                problems.push(
                    fmt(
                        _('{name}: the sources map pins another sha256 than the snapshot; nothing installed'),
                        {
                            name: pkg.name,
                        },
                    ),
                );
                outside.push({ name: pkg.name, version: pkg.version, status: 'failed' });
                continue;
            }
            // An entry without a pin keeps the pin the snapshot recorded.
            const pin = own?.sha256 ?? pkg.source?.sha256;
            const chosen = own ?? pkg.source ?? sourceOf(sources, pkg.name);
            const source = chosen !== undefined && pin !== undefined ? { ...chosen, sha256: pin } : chosen;
            outside.push(
                await restoreOutside(phone, pkg, source, installed, { fetch, allowUnverified }, problems),
            );
        }
        const flatpaks = restoreFlatpaks(phone, snapshot.flatpaks, problems);
        const units = enableUnits(phone, snapshot.units, problems);
        phone.say(_('restore: counting'));
        const after = countFiles(phone, home, snapshot.excludes);
        return { outside, flatpaks, units, apt, host_keys_trusted, after };
    });
    writeRestoredCounts(directory, after);
    const compare = compareCounts(snapshot.counts, parseCounts(after));
    if (!compare.ok) {
        const names = compare.rows.filter((row) => !row.ok).map((row) => row.name);
        problems.push(fmt(_('counts short: {names}'), { names: names.join(', ') }));
    }
    return {
        ...report,
        compare,
        problems,
        ok: problems.length === 0,
        next: _(
            'log out and in (or reboot) so NetworkManager, sshd and bluetoothd read their files again, then run the keyring step',
        ),
    };
}

/** Returns how many host keys from the snapshot are trusted now. */
function restoreFiles(phone: Phone, directory: string, home: string): number {
    phone.say('restore: home.tar');
    phone.ssh(homeUntarCommand(home), {
        what: _('unpacking the home directory'),
        stdinPath: join(directory, 'home.tar'),
    });
    phone.say('restore: system.tar');
    withUpload(phone, join(directory, 'system.tar'), 'system.tar', _('uploading system.tar'), (remote) => {
        const answer = phone.sudo(RESTORE_SYSTEM_SCRIPT, {
            what: _('restoring the system files'),
            args: [remote, '/'],
        });
        phone.say(answer.trim());
    });
    return trustRestoredKeys(phone);
}

/**
 * Trusts the host keys system.tar put back.
 *
 * sshd still shows the fresh install's key until it restarts, then the old
 * one. Both stay in known_hosts, so neither connection is refused. The keys
 * are read over the connection the current key vouches for.
 */
function trustRestoredKeys(phone: Phone): number {
    const keys = phone.ssh(HOST_KEYS_COMMAND, { what: _('reading the restored host keys') });
    const { knownHostsFile, alias } = phone.target;
    const added = trustHostKeys(knownHostsFile, alias, keys);
    phone.say(fmt(_('restore: {count} restored host keys trusted'), { count: added }));
    return added;
}

/**
 * Copies a file to the phone for the time `work` runs.
 *
 * It goes into a fresh private folder. Python used a fixed name in /tmp, which
 * another account on the phone could create first and swap before root reads it.
 */
function withUpload(
    phone: Phone,
    local: string,
    name: string,
    what: string,
    work: (remote: string) => void,
): void {
    const folder = phone.ssh('mktemp -d /tmp/phone-bench.XXXXXXXX', { what }).trim();
    if (!UPLOAD_DIRECTORY.test(folder)) {
        throw new BackupError(
            fmt(_('mktemp on the phone answered no usable folder: {answer}'), { answer: folder }),
        );
    }
    try {
        const remote = `${folder}/${name}`;
        phone.ssh(`umask 077; cat > ${shellQuote(remote)}`, { what, stdinPath: local });
        work(remote);
    } finally {
        phone.try(`rm -rf ${shellQuote(folder)}`);
    }
}

/** Runs one optional step; its failure becomes a problem in the report. */
function attempt(name: string, problems: string[], work: () => void): boolean {
    try {
        work();
        return true;
    } catch (error) {
        if (!(error instanceof BackupError)) throw error;
        problems.push(`${name}: ${error.message}`);
        return false;
    }
}

function restoreApt(
    phone: Phone,
    snapshot: Snapshot,
    installed: ReadonlyMap<string, string>,
    problems: string[],
): RestoreRecord['apt'] {
    const wanted = snapshot.apt.map((pkg) => pkg.name).filter((name) => !installed.has(name));
    let unavailable: string[] = [];
    if (wanted.length === 0) return { missing: 0, unavailable };
    attempt('apt', problems, () => {
        phone.say(_('restore: apt update'));
        phone.sudo('apt-get update', { what: 'apt-get update', env: NONINTERACTIVE });
        const names = wanted.map(shellQuote).join(' ');
        const policy = parsePolicy(
            phone.ssh(`apt-cache policy ${names} 2> /dev/null`, { what: 'apt-cache policy' }),
        );
        const offered = (name: string): boolean => Boolean(policy.get(name)?.candidate);
        unavailable = wanted.filter((name) => !offered(name));
        if (unavailable.length > 0) {
            problems.push(
                fmt(_('apt offers no candidate for {count} packages'), { count: unavailable.length }),
            );
        }
        const available = wanted.filter(offered);
        for (let start = 0; start < available.length; start += APT_CHUNK) {
            const chunk = available.slice(start, start + APT_CHUNK);
            phone.say(fmt(_('restore: apt install {count} packages'), { count: chunk.length }));
            phone.sudo('apt-get install -y --no-install-recommends "$@"', {
                what: 'apt-get install',
                args: chunk,
                env: NONINTERACTIVE,
            });
        }
    });
    return { missing: wanted.length, unavailable };
}

async function restoreOutside(
    phone: Phone,
    pkg: OutsidePackage,
    source: PackageSource | undefined,
    installed: ReadonlyMap<string, string>,
    { fetch, allowUnverified }: { fetch: FetchBytes; allowUnverified: boolean },
    problems: string[],
): Promise<OutsideResult> {
    const { name, version } = pkg;
    if (installed.get(name) === version) return { name, version, status: 'already installed' };
    if (source === undefined) {
        problems.push(fmt(_('{name} {version}: no recorded source, install it by hand'), { name, version }));
        return { name, version, status: 'no recorded source' };
    }
    try {
        phone.say(fmt(_('restore: {name} from its source'), { name }));
        const deb = await downloadDeb(source, pkg, fetch, sha256Hex, { allowUnverified });
        installDeb(phone, name, deb.data);
        if (!deb.verified) {
            problems.push(fmt(_('{name}: installed as allowed, but no checksum vouches for it'), { name }));
        }
        return { name, version, status: 'installed', sha256_verified: deb.verified };
    } catch (error) {
        if (!(error instanceof BackupError)) throw error;
        problems.push(`${name}: ${error.message}`);
        return { name, version, status: 'failed' };
    }
}

function installDeb(phone: Phone, name: string, deb: Uint8Array): void {
    const directory = mkdtempSync(join(tmpdir(), 'phone-bench-deb-'));
    try {
        const local = writePrivate(join(directory, 'package.deb'), deb);
        const file = `${name.replace(/[^A-Za-z0-9.+-]/g, '_')}.deb`;
        withUpload(phone, local, file, _('uploading a deb'), (remote) => {
            phone.sudo('apt-get install -y "$1"', {
                what: _('installing a deb'),
                args: [remote],
                env: NONINTERACTIVE,
            });
        });
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

function restoreFlatpaks(
    phone: Phone,
    apps: readonly FlatpakApp[],
    problems: string[],
): { application: string; status: string }[] {
    let have = new Set<string>();
    attempt('flatpak', problems, () => {
        const list = phone.ssh(flatpakListCommand('installation,application'), { what: 'flatpak list' });
        have = new Set(list.split('\n'));
    });
    const results: { application: string; status: string }[] = [];
    for (const app of apps) {
        const { application, installation, origin, branch } = app;
        if (have.has(`${installation}\t${application}`)) continue;
        phone.say(fmt(_('restore: flatpak {application}'), { application }));
        const flag = flatpakInstallation(installation);
        // Only the system installation belongs to root.
        const run = (command: string, what: string): string =>
            installation === 'system' ? phone.sudo(command, { what }) : phone.ssh(command, { what });
        const installed = attempt(`flatpak ${application}`, problems, () => {
            if (origin === 'flathub') {
                run(
                    `flatpak remote-add ${flag} --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo`,
                    'flatpak remote-add',
                );
            }
            const ref = branch ? `${application}//${branch}` : application;
            run(
                `flatpak install ${flag} -y --noninteractive ${shellQuote(origin)} ${shellQuote(ref)}`,
                'flatpak install',
            );
        });
        results.push({ application, status: installed ? 'installed' : 'failed' });
    }
    return results;
}

function enableUnits(phone: Phone, units: readonly string[], problems: string[]): Record<string, string> {
    const results: Record<string, string> = {};
    for (const unit of units) {
        const { status } = phone.try(enableUnitCommand(unit));
        results[unit] = status === 0 ? 'ok' : 'failed';
        if (status !== 0) problems.push(fmt(_('user unit {unit} could not be enabled'), { unit }));
    }
    return results;
}
