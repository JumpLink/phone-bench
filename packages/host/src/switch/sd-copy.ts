// Copy between a host directory and the Switch SD card's FAT partition,
// and hekate's Fix Archive Bit from the host.
//
// A full card takes far longer than one MCP call may run, so a copy is a
// job: startCopy creates the job and returns its id, job_status reports the
// rsync progress and, once done, the verification. The worker checks that
// every source file arrived with the same size; rsync without --delete never
// removes anything at the destination.

import Gio from 'gi://Gio';
import {
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';

import { SdError, _, cardSubdir, fatPartition, fmt, requireWritableCard } from '@phone-bench/core';

import { runningJobs, sdJobsRoot, startJob } from '../jobs.js';
import type { JobSpec, JobStatus } from '../jobs.js';
import { runProgram } from '../program.js';
import { findDisk, options as udisksOptions, run as sdRun, unmount } from './sd.js';
import type { SdRunner } from './sd.js';

// linux/msdos_fs.h: FAT_IOCTL_GET_ATTRIBUTES / _SET_ATTRIBUTES, ATTR_ARCH.
export const ATTR_ARCH = 0x20;

// Before the first restore the card is empty, so an empty source would only
// hide a wrong path.
const MIN_SOURCE_FILES = 1;
const SAMPLE = 20;

/** The jobs that touch a card, a root partition or a Linux phone; one at a time. */
export function jobsRoot(): string {
    return sdJobsRoot();
}

/** Every regular file under root, by its relative name, with its size. */
export function fileList(root: string): Map<string, number> {
    const files = new Map<string, number>();
    const walk = (directory: string): void => {
        for (const name of readdirSync(directory)) {
            const path = join(directory, name);
            const info = lstatSync(path);
            if (info.isSymbolicLink()) continue;
            if (info.isDirectory()) walk(path);
            else if (info.isFile()) files.set(relative(root, path), info.size);
        }
    };
    walk(root);
    return files;
}

/** Every source file at the destination with the same size. */
export function verify(
    source: string,
    dest: string,
): {
    files: number;
    bytes: number;
    missing_or_differing: number;
    sample: string[];
} {
    const want = fileList(source);
    const bad: string[] = [];
    for (const name of [...want.keys()].sort()) {
        const target = join(dest, name);
        let size: number | undefined;
        try {
            const info = statSync(target);
            if (info.isFile()) size = info.size;
        } catch {
            size = undefined;
        }
        if (size !== want.get(name)) bad.push(name);
    }
    return {
        files: want.size,
        bytes: [...want.values()].reduce((sum, size) => sum + size, 0),
        missing_or_differing: bad.length,
        sample: bad.slice(0, SAMPLE),
    };
}

/** Mounts the card's partitions the way the desktop does, under /run/media. */
export function mount(
    device: string,
    runner: SdRunner = sdRun,
    sysBlock: string = '/sys/block',
): Record<string, readonly string[] | null> {
    const disk = findDisk(device, runner, sysBlock);
    const seen: Record<string, readonly string[] | null> = {};
    for (const part of disk.partitions) {
        if (!part.fstype) continue;
        if (part.mountpoints.length === 0) {
            call(runner, part.path, 'Filesystem.Mount', udisksOptions());
        }
        seen[part.path] = part.mountpoints.length > 0 ? part.mountpoints : null;
    }
    const after = findDisk(device, runner, sysBlock);
    const mounts: Record<string, readonly string[] | null> = {};
    for (const part of after.partitions) {
        if (part.path in seen) mounts[part.path] = part.mountpoints;
    }
    return mounts;
}

function call(runner: SdRunner, path: string, method: string, ...args: string[]): string {
    return runner([
        'gdbus',
        'call',
        '--system',
        '--timeout',
        '900',
        '--dest',
        'org.freedesktop.UDisks2',
        '--object-path',
        `/org/freedesktop/UDisks2/block_devices/${path.replace(/^\/dev\//, '')}`,
        '--method',
        `org.freedesktop.UDisks2.${method}`,
        ...args,
    ]);
}

/** Unmounts every partition and, for a real card, powers the reader slot off. */
export function eject(
    device: string,
    runner: SdRunner = sdRun,
    sysBlock: string = '/sys/block',
    root: string = jobsRoot(),
): Record<string, unknown> {
    if (runningJobs(root).length > 0) throw new SdError(_('a copy job is still running'));
    const disk = findDisk(device, runner, sysBlock);
    for (const part of disk.partitions) unmount(runner, part);
    let poweredOff = false;
    if (disk.kname.startsWith('sd')) {
        runner(['udisksctl', 'power-off', '-b', disk.path, '--no-user-interaction']);
        poweredOff = true;
    }
    return {
        device: disk.path,
        unmounted: disk.partitions.map((part) => part.path),
        powered_off: poweredOff,
    };
}

/** How a copy is configured; every machine part has a seam for a test. */
export interface CopyOptions {
    dryRun?: boolean;
    runner?: SdRunner;
    sysBlock?: string;
    root?: string;
    /** Whether to start the worker; a test runs the job itself. */
    spawn?: boolean;
    desktopMounts?: string;
}

/** restore: hostDir -> card FAT/subdir. backup: card FAT/subdir -> hostDir. */
export function startCopy(
    direction: string,
    device: string,
    hostDir: string,
    subdir: string = '',
    options: CopyOptions = {},
): Record<string, unknown> {
    if (direction !== 'restore' && direction !== 'backup') {
        throw new SdError(fmt(_('direction is restore or backup, not {direction}'), { direction }));
    }
    const runner = options.runner ?? sdRun;
    const sysBlock = options.sysBlock ?? '/sys/block';
    const root = options.root ?? jobsRoot();
    if (runningJobs(root).length > 0) throw new SdError(_('a copy job is still running'));
    const disk = findDisk(device, runner, sysBlock);
    if (direction === 'restore') requireWritableCard(disk, undefined, options.desktopMounts);
    const part = fatPartition(disk);
    if (part.mountpoints.length === 0) {
        throw new SdError(fmt(_('{path} is not mounted, call sd_mount first'), { path: part.path }));
    }
    const relativeSubdir = cardSubdir(subdir);
    const card =
        relativeSubdir === ''
            ? (part.mountpoints[0] as string)
            : join(part.mountpoints[0] as string, relativeSubdir);
    const host = hostDir;
    if (!isAbsolute(hostDir)) {
        throw new SdError(fmt(_('host_dir must be absolute: {path}'), { path: hostDir }));
    }
    let source: string;
    let dest: string;
    if (direction === 'restore') {
        if (!isDirectory(host)) throw new SdError(fmt(_('{path} is not a directory'), { path: host }));
        if (fileList(host).size < MIN_SOURCE_FILES) {
            throw new SdError(fmt(_('{path} holds no files'), { path: host }));
        }
        source = host;
        dest = card;
    } else {
        if (!isDirectory(card)) {
            throw new SdError(fmt(_('{path} is not a directory on the card'), { path: card }));
        }
        if (existsSync(host) && readdirSync(host).length > 0) {
            throw new SdError(
                fmt(_('{path} is not empty; a backup goes into a new directory'), { path: host }),
            );
        }
        source = card;
        dest = host;
    }
    const spec = { direction, device: disk.path, source, dest };
    if (options.dryRun) {
        const files = fileList(source);
        return {
            ...spec,
            dry_run: true,
            files: files.size,
            bytes: [...files.values()].reduce((sum, size) => sum + size, 0),
        };
    }
    const started = startJob(
        root,
        direction,
        { worker: 'sd-copy', ...spec },
        options.spawn === false ? () => 0 : undefined,
    );
    return { job: started.job, ...spec, dry_run: false };
}

function isDirectory(path: string): boolean {
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}

// --- archive bits -----------------------------------------------------------

/**
 * The FAT attributes of one directory.
 *
 * GJS cannot call ioctl, so the real backend uses `fatattr` (the same
 * FAT_IOCTL_GET/SET_ATTRIBUTES through the kernel). With `newValue` it sets
 * the attributes, without it reads them.
 */
export function fatAttributes(path: string, newValue?: number): number {
    if (newValue === undefined) {
        const result = runProgram(['fatattr', path]);
        if (!result.ok) throw fatattrError(result.stderr || result.stdout);
        return parseFatattr(result.stdout);
    }
    const set = (newValue & ATTR_ARCH) !== 0 ? '+A' : '-A';
    const result = runProgram(['fatattr', set, path]);
    if (!result.ok) throw fatattrError(result.stderr || result.stdout);
    return newValue;
}

/** The failure of fatattr, with ENOTTY kept for isFat: another file system answers that. */
function fatattrError(output: string): SdError {
    const detail = output.trim();
    const error = new SdError(`fatattr: ${detail}`) as SdError & { code?: string };
    if (/inappropriate ioctl|Invalid argument|ENOTTY|EINVAL/i.test(detail)) error.code = 'ENOTTY';
    return error;
}

/** The attribute letters fatattr prints, as the ATTR_ bits. */
function parseFatattr(text: string): number {
    const letters = text.toLowerCase();
    let attributes = 0;
    if (letters.includes('r')) attributes |= 0x01;
    if (letters.includes('h')) attributes |= 0x02;
    if (letters.includes('s')) attributes |= 0x04;
    if (letters.includes('a')) attributes |= ATTR_ARCH;
    if (letters.includes('d')) attributes |= 0x10;
    return attributes;
}

/** Whether the path is on a FAT file system; another one is not an error. */
export function isFat(
    path: string,
    attributes: (path: string, newValue?: number) => number = fatAttributes,
): boolean {
    try {
        attributes(path);
    } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === 'ENOTTY' || code === 'EINVAL') return false;
        throw error;
    }
    return true;
}

export interface ArchiveOptions {
    dryRun?: boolean;
    attributes?: (path: string, newValue?: number) => number;
}

/**
 * hekate's Fix Archive Bit for the tree under root, from the host.
 *
 * Horizon stores a file over 4 GiB, and every installed NCA, as a folder of
 * parts 00, 01, ... and knows such a folder only by its FAT archive bit.
 * Linux creates folders without it, so after a copy from the host every game
 * reports corrupted data. Like hekate: a folder holding a file 00 gets the
 * bit, every other folder loses it.
 */
export function fixArchiveBits(root: string, options: ArchiveOptions = {}): Record<string, unknown> {
    const attributes = options.attributes ?? fatAttributes;
    const changed = { set: 0, cleared: 0, folders: 0 };
    const sample: string[] = [];
    const walk = (directory: string): void => {
        for (const name of readdirSync(directory).sort()) {
            const path = join(directory, name);
            let info;
            try {
                info = lstatSync(path);
            } catch {
                continue;
            }
            if (!info.isDirectory()) continue;
            changed.folders += 1;
            const attrs = attributes(path);
            const wanted = isFile(join(path, '00'));
            if (wanted === ((attrs & ATTR_ARCH) !== 0)) {
                walk(path);
                continue;
            }
            if (wanted) changed.set += 1;
            else changed.cleared += 1;
            if (sample.length < SAMPLE) sample.push(relative(root, path));
            if (!options.dryRun) attributes(path, wanted ? attrs | ATTR_ARCH : attrs & ~ATTR_ARCH);
            walk(path);
        }
    };
    walk(root);
    return { root, ...changed, sample, dry_run: options.dryRun === true };
}

function isFile(path: string): boolean {
    try {
        return statSync(path).isFile();
    } catch {
        return false;
    }
}

/** fix_archive_bits over the whole FAT partition of a mounted card. */
export function fixCardArchiveBits(device: string, options: CopyOptions = {}): Record<string, unknown> {
    const runner = options.runner ?? sdRun;
    const sysBlock = options.sysBlock ?? '/sys/block';
    if (!options.dryRun && runningJobs(options.root ?? jobsRoot()).length > 0) {
        throw new SdError(_('a copy job is still running'));
    }
    const disk = findDisk(device, runner, sysBlock);
    if (!options.dryRun) requireWritableCard(disk, undefined, options.desktopMounts);
    const part = fatPartition(disk);
    if (part.mountpoints.length === 0) {
        throw new SdError(fmt(_('{path} is not mounted, call sd_mount first'), { path: part.path }));
    }
    const mounted = part.mountpoints[0] as string;
    if (!isFat(mounted)) {
        throw new SdError(fmt(_('{path} is not a FAT file system'), { path: mounted }));
    }
    const result = fixArchiveBits(mounted, { dryRun: options.dryRun });
    if (!options.dryRun) runProgram(['sync', '-f', mounted]);
    return result;
}

// --- the worker -------------------------------------------------------------

/** Runs rsync with the job log as its output (a test silences it). */
function rsync(source: string, dest: string, quiet: boolean): number {
    const launcher = new Gio.SubprocessLauncher({ flags: Gio.SubprocessFlags.NONE });
    if (quiet) launcher.set_stdout_file_path('/dev/null');
    // -rlt, not -a: FAT has no owners, permissions or symlinks.
    const child = launcher.spawnv(['rsync', '-rlt', '--info=progress2', `${source}/`, `${dest}/`]);
    child.wait(null);
    return child.get_exit_status();
}

/** The worker's side: copies the tree of one spec and verifies it. */
export function copyJob(
    spec: JobSpec,
    options: { quiet?: boolean; attributes?: (path: string, newValue?: number) => number } = {},
): JobStatus {
    const quiet = options.quiet === true;
    const source = String(spec.source);
    const dest = String(spec.dest);
    const status: Record<string, unknown> = { state: 'failed' };
    try {
        mkdirSync(dest, { recursive: true });
        const rsyncExit = rsync(source, dest, quiet);
        let archiveBits: Record<string, unknown> | undefined;
        if (spec.direction === 'restore' && isFat(dest, options.attributes)) {
            archiveBits = fixArchiveBits(dest, { attributes: options.attributes });
        }
        // Only the destination's file system: a global sync would wait for every disk.
        runProgram(['sync', '-f', dest]);
        const verified = verify(source, dest);
        Object.assign(status, { rsync_exit: rsyncExit, ...verified });
        if (archiveBits !== undefined) {
            status.archive_bits = {
                set: archiveBits.set,
                cleared: archiveBits.cleared,
                folders: archiveBits.folders,
            };
        }
        const ok = rsyncExit === 0 && verified.missing_or_differing === 0;
        status.state = ok ? 'done' : 'failed';
    } catch (error) {
        status.error = (error as Error).message;
    }
    return status as JobStatus;
}

/** Runs one copy job directory and always writes a status.json. */
export function runJob(
    directory: string,
    options: { quiet?: boolean; attributes?: (path: string, newValue?: number) => number } = {},
): number {
    const spec = JSON.parse(readFileSync(join(directory, 'spec.json'), 'utf8')) as JobSpec;
    const status = copyJob(spec, options);
    writeFileSync(join(directory, 'status.json'), JSON.stringify(status));
    return status.state === 'done' ? 0 : 1;
}
