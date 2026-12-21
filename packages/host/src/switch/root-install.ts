// Write a root file system image onto the console's Linux partition over SSH.
//
// The host cannot open the card's partition raw without a password (polkit
// open-device), so the console writes it: booted into the RAM initramfs, it
// takes the image over USB networking straight into the partition. The image
// is a VibeOS system zip (rootfs.img.0, .1, ... with vibeos-sums.txt) or a plain
// ext4 image. After the write the console reads the partition back and its hash
// must match. The file system keeps the image's size; VibeOS's first boot grows
// it to the partition (vibeos-growroot).
//
// Optional extras land in the written root afterwards: a payload tar unpacked
// into it, as a VibeOS device zip does, and .deb files for vibeos-device-setup,
// which installs them offline on the first boot.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import { createHash } from 'node:crypto';
import {
    closeSync,
    existsSync,
    openSync,
    readFileSync,
    readSync,
    readdirSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';

import { SdError, _ } from '@phone-bench/core';
import { runningJobs, sdJobsRoot, startJob } from '../jobs.js';
import type { JobStatus } from '../jobs.js';
import { zipEntries, zipMember } from '../zip.js';
import type { RangeReader } from '../zip.js';

export const HOST = 'root@10.0.0.2';
export const SSH_OPTIONS = [
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=no',
    '-o',
    'UserKnownHostsFile=/dev/null',
    '-o',
    'LogLevel=ERROR',
    '-o',
    'ConnectTimeout=6',
    '-o',
    'ServerAliveInterval=10',
];
export const CHUNK = 4 << 20;
export const PROGRESS_STEP = 256 << 20;
export const ROOT_LABEL = 'vibeos';
export const DEBS_DIR = '/var/lib/vibeos/device/debs';
export const MOUNT = '/mnt/vibeos-root';
const PARTITION = /^\/dev\/(mmcblk[0-9]+)p([0-9]+)$/;

/** What a remote command answered. */
export interface SshResult {
    readonly status: number;
    readonly stdout: Uint8Array;
    readonly stderr: Uint8Array;
}

/** How to run one command on the console; a test hands over a fake. */
export type Ssh = (
    command: string,
    options?: { host?: string; timeout?: number; data?: Uint8Array },
) => SshResult;

export function sshArgv(host: string, command: string): string[] {
    return ['ssh', ...SSH_OPTIONS, host, command];
}

/** Runs one command on the console over ssh, with binary stdin when given. */
export function ssh(
    command: string,
    options: { host?: string; timeout?: number; data?: Uint8Array } = {},
): SshResult {
    const host = options.host ?? HOST;
    const timeout = options.timeout ?? 60;
    const flags =
        Gio.SubprocessFlags.STDOUT_PIPE |
        Gio.SubprocessFlags.STDERR_PIPE |
        (options.data !== undefined ? Gio.SubprocessFlags.STDIN_PIPE : Gio.SubprocessFlags.NONE);
    const subprocess = Gio.Subprocess.new(sshArgv(host, command), flags);
    const cancellable = new Gio.Cancellable();
    const sourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeout * 1000, () => {
        cancellable.cancel();
        subprocess.force_exit();
        return false;
    });
    try {
        if (options.data !== undefined) {
            const stdin = subprocess.get_stdin_pipe() as Gio.OutputStream;
            stdin.write_all(options.data, null);
            stdin.close(null);
        }
        const [, stdout, stderr] = subprocess.communicate_utf8(null, cancellable);
        return {
            status: subprocess.get_exit_status(),
            stdout: new TextEncoder().encode(stdout),
            stderr: new TextEncoder().encode(stderr),
        };
    } catch (error) {
        subprocess.force_exit();
        return {
            status: -1,
            stdout: new Uint8Array(),
            stderr: new TextEncoder().encode(
                cancellable.is_cancelled()
                    ? `timed out after ${timeout} s`
                    : error instanceof Error
                      ? error.message
                      : String(error),
            ),
        };
    } finally {
        GLib.source_remove(sourceId);
    }
}

/** What an image is made of: one file, or the parts of a VibeOS system zip. */
export interface ImageSource {
    readonly kind: 'zip' | 'image';
    readonly path: string;
    readonly size: number;
    readonly sha256?: string;
    readonly parts: string[];
}

/** A range reader over one open file descriptor. */
function fileReader(fd: number): RangeReader {
    return async (start, end) => {
        const length = end - start + 1;
        const buffer = new Uint8Array(length);
        let offset = 0;
        while (offset < length) {
            const got = readSync(fd, buffer, offset, length - offset, start + offset);
            if (got === 0) break;
            offset += got;
        }
        return buffer.subarray(0, offset);
    };
}

function isZip(path: string): boolean {
    const fd = openSync(path, 'r');
    try {
        const magic = new Uint8Array(4);
        const got = readSync(fd, magic, 0, 4, 0);
        return (
            got === 4 &&
            magic[0] === 0x50 &&
            magic[1] === 0x4b &&
            ((magic[2] === 0x03 && magic[3] === 0x04) || (magic[2] === 0x05 && magic[3] === 0x06))
        );
    } finally {
        closeSync(fd);
    }
}

/** Size, expected SHA-256 and the parts that make up the image. */
export async function imageSource(path: string): Promise<ImageSource> {
    let total: number;
    try {
        if (!statSync(path).isFile()) throw new Error('not a file');
        total = statSync(path).size;
    } catch {
        throw new SdError(`${path} is not a file`);
    }
    if (!isZip(path)) {
        return { kind: 'image', path, size: total, parts: [basename(path)] };
    }
    const fd = openSync(path, 'r');
    try {
        const read = fileReader(fd);
        const entries = await zipEntries(read, total);
        let sumsText: string;
        try {
            sumsText = new TextDecoder().decode(await zipMember(read, total, 'vibeos-sums.txt'));
        } catch {
            throw new SdError(`${path} has no vibeos-sums.txt: not a VibeOS system zip`);
        }
        const fields: Record<string, string[]> = {};
        for (const line of sumsText.split('\n')) {
            const words = line.split(/\s+/).filter(Boolean);
            if (words[0] !== undefined) fields[words[0]] = words.slice(1);
        }
        if (fields.rootfs === undefined || fields.rootfs.length < 2) {
            throw new SdError(`${path}: vibeos-sums.txt names no rootfs`);
        }
        const size = Number(fields.rootfs[0]);
        const sha = fields.rootfs[1] as string;
        const count = Number(fields.chunks?.[0] ?? 1);
        const parts =
            fields.chunks !== undefined
                ? Array.from({ length: count }, (_, index) => `rootfs.img.${index}`)
                : ['rootfs.img'];
        const names = new Set(entries.map((entry) => entry.name));
        const missing = parts.filter((part) => !names.has(part));
        if (missing.length > 0) throw new SdError(`${path} lacks ${missing.join(', ')}`);
        const stored = parts.reduce(
            (sum, part) => sum + (entries.find((entry) => entry.name === part)?.size ?? 0),
            0,
        );
        if (stored < size) throw new SdError(`${path}: the parts hold ${stored} bytes, the sums say ${size}`);
        return { kind: 'zip', path, size, sha256: sha, parts };
    } finally {
        closeSync(fd);
    }
}

/** The image's bytes in order, exactly size of them. */
export async function* readImage(source: ImageSource): AsyncGenerator<Uint8Array> {
    let left = source.size;
    const path = source.path;
    if (source.kind === 'zip') {
        const total = statSync(path).size;
        const fd = openSync(path, 'r');
        try {
            const read = fileReader(fd);
            for (const part of source.parts) {
                if (left === 0) break;
                const data = await zipMember(read, total, part);
                let offset = 0;
                while (left > 0 && offset < data.length) {
                    const take = Math.min(CHUNK, left, data.length - offset);
                    yield data.subarray(offset, offset + take);
                    offset += take;
                    left -= take;
                }
            }
        } finally {
            closeSync(fd);
        }
    } else {
        const fd = openSync(path, 'r');
        try {
            while (left > 0) {
                const block = new Uint8Array(Math.min(CHUNK, left));
                const got = readSync(fd, block, 0, block.length, null);
                if (got === 0) break;
                left -= got;
                yield block.subarray(0, got);
            }
        } finally {
            closeSync(fd);
        }
    }
    if (left > 0) throw new SdError(`${path} ended ${left} bytes early`);
}

// One round trip that tells everything the guard needs. BusyBox: no readlink -f,
// no lsblk; sysfs and blkid are enough.
const PROBE = `
set -u
p=$1; name=\${p#/dev/}; disk=$2
[ -b "$p" ] && echo block=1 || echo block=0
echo sectors=$(cat /sys/class/block/$name/size 2>/dev/null || echo 0)
ls /sys/class/block | grep -q "^\${disk}boot[0-9]" && echo emmc=1 || echo emmc=0
grep -q "^$p " /proc/mounts && echo mounted=1 || echo mounted=0
b=$(blkid "$p" 2>/dev/null)
echo "label=$(printf '%s' "$b" | sed -n 's/.* LABEL="\\([^"]*\\)".*/\\1/p')"
echo "type=$(printf '%s' "$b" | sed -n 's/.* TYPE="\\([^"]*\\)".*/\\1/p')"
`;

/** Quotes one argument for a POSIX shell, as Python's shlex.quote does. */
export function shellQuote(value: string): string {
    if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
    return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** What the console says about a partition before anything is written. */
export interface Target {
    readonly partition: string;
    readonly number: number;
    readonly block: boolean;
    readonly bytes: number;
    readonly emmc: boolean;
    readonly mounted: boolean;
    readonly label: string;
    readonly type: string;
}

export function probe(partition: string, run: Ssh = ssh): Target {
    const match = PARTITION.exec(partition);
    if (match === null) {
        throw new SdError(`${partition} is not an mmcblk partition (/dev/mmcblkNpM)`);
    }
    const disk = match[1] as string;
    const number = Number(match[2]);
    const result = run(`sh -c ${shellQuote(PROBE)} - ${shellQuote(partition)} ${disk}`, { timeout: 30 });
    if (result.status !== 0) {
        const detail = new TextDecoder().decode(result.stderr).trim();
        throw new SdError(`the console does not answer over SSH: ${detail || result.status}`);
    }
    const fields: Record<string, string> = {};
    for (const line of new TextDecoder().decode(result.stdout).split('\n')) {
        const index = line.indexOf('=');
        if (index >= 0) fields[line.slice(0, index)] = line.slice(index + 1);
    }
    return {
        partition,
        number,
        block: fields.block === '1',
        bytes: Number(fields.sectors || 0) * 512,
        emmc: fields.emmc === '1',
        mounted: fields.mounted === '1',
        label: fields.label ?? '',
        type: fields.type ?? '',
    };
}

/** Only the card's Linux partition, never Horizon's FAT, the eMMC or a mounted file system. */
export function checkTarget(target: Target, size: number): void {
    const name = target.partition;
    if (!target.block) throw new SdError(`${name} does not exist on the console`);
    if (target.emmc) throw new SdError(`${name} is on the eMMC, not the SD card`);
    if (target.number === 1) throw new SdError(`${name} is the card's first partition, Horizon's FAT`);
    if (target.mounted) throw new SdError(`${name} is mounted on the console`);
    if (target.label !== ROOT_LABEL) {
        throw new SdError(
            `${name} carries the label ${target.label === '' ? '(none)' : `'${target.label}'`}, not '${ROOT_LABEL}': ` +
                'only a partition made by sd_format_linux or a VibeOS root is overwritten',
        );
    }
    if (target.bytes < size)
        throw new SdError(`${name} holds ${target.bytes} bytes, the image needs ${size}`);
}

/** The extras of an install: a payload tar and the .deb files for the first boot. */
export function extras(
    payload: string | undefined,
    debsDir: string | undefined,
): { payload: string | null; debs: string[] } {
    const extrasRecord: { payload: string | null; debs: string[] } = { payload: null, debs: [] };
    if (payload) {
        if (!existsSync(payload) || !statSync(payload).isFile()) {
            throw new SdError(`${payload} is not a file`);
        }
        extrasRecord.payload = payload;
    }
    if (debsDir) {
        const path = debsDir;
        const debs = existsSync(path)
            ? readdirSync(path)
                  .filter((name) => name.endsWith('.deb'))
                  .sort()
                  .map((name) => join(path, name))
            : [];
        if (debs.length === 0) throw new SdError(`${debsDir} holds no .deb files`);
        extrasRecord.debs = debs;
    }
    return extrasRecord;
}

/** How an install is configured; every machine part has a seam for a test. */
export interface InstallOptions {
    payload?: string;
    debsDir?: string;
    dryRun?: boolean;
    run?: Ssh;
    root?: string;
    spawn?: boolean;
}

/** Starts (or plans) the write of a root image onto the console's Linux partition. */
export async function startInstall(
    image: string,
    partition: string,
    options: InstallOptions = {},
): Promise<Record<string, unknown>> {
    const root = options.root ?? sdJobsRoot();
    if (runningJobs(root).length > 0) throw new SdError(_('a copy or install job is still running'));
    const source = await imageSource(image);
    const target = probe(partition, options.run);
    checkTarget(target, source.size);
    const spec = {
        direction: 'install',
        device: partition,
        source: source.path,
        dest: partition,
        image: source,
        ...extras(options.payload, options.debsDir),
    };
    if (options.dryRun) return { ...spec, target, dry_run: true };
    const started = startJob(
        root,
        'install',
        { worker: 'root-install', ...spec },
        options.spawn === false ? () => 0 : undefined,
    );
    return { job: started.job, ...spec };
}

/** A writer that streams the image into the console's ssh stdin. */
export interface ImageWriter {
    write(data: Uint8Array): void;
    close(): void;
    result(): { status: number; stderr: string };
}

export type WriterSpawn = (partition: string, host: string) => ImageWriter;

/** The real writer: ssh runs `cat > partition && sync` and reads the image on stdin. */
export function sshWriter(partition: string, host: string = HOST): ImageWriter {
    const process = Gio.Subprocess.new(
        sshArgv(host, `cat > ${shellQuote(partition)} && sync`),
        Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
    );
    const stdin = process.get_stdin_pipe() as Gio.OutputStream;
    let closed = false;
    return {
        write(data: Uint8Array): void {
            stdin.write_all(data, null);
        },
        close(): void {
            if (closed) return;
            closed = true;
            stdin.close(null);
        },
        result(): { status: number; stderr: string } {
            const [, , stderr] = process.communicate_utf8(null, null);
            return { status: process.get_exit_status(), stderr };
        },
    };
}

/** Streams the image into the partition; the SHA-256 of what went out. */
export async function writeImage(
    source: ImageSource,
    partition: string,
    host: string = HOST,
    spawn: WriterSpawn = sshWriter,
    say: (text: string) => void = (text) => console.log(text),
): Promise<string> {
    const writer = spawn(partition, host);
    const digest = createHash('sha256');
    let sent = 0;
    let mark = PROGRESS_STEP;
    try {
        for await (const block of readImage(source)) {
            digest.update(block);
            writer.write(block);
            sent += block.length;
            if (sent >= mark) {
                say(`written ${sent >> 20} of ${source.size >> 20} MiB`);
                mark += PROGRESS_STEP;
            }
        }
    } catch {
        // A broken pipe is not the error to show: result() has ssh's own.
    } finally {
        writer.close();
    }
    const { status, stderr } = writer.result();
    if (status !== 0 || sent !== source.size) {
        throw new SdError(`the write stopped at ${sent} of ${source.size} bytes: ${stderr.trim()}`);
    }
    return digest.digest('hex');
}

function check(result: SshResult, what: string): Uint8Array {
    if (result.status !== 0) {
        const detail = new TextDecoder().decode(result.stderr).trim();
        throw new SdError(`${what} failed (${result.status}): ${detail}`);
    }
    return result.stdout;
}

/** Mounts the written root, adds the payload and the debs, and returns what was done. */
export function finishRoot(spec: Record<string, unknown>, run: Ssh = ssh): string[] {
    const partition = String(spec.dest);
    const done: string[] = [];
    const payload = typeof spec.payload === 'string' ? spec.payload : undefined;
    const debs = Array.isArray(spec.debs) ? (spec.debs as string[]) : [];
    if (payload === undefined && debs.length === 0) return done;
    const quoted = shellQuote(partition);
    check(
        run(`mkdir -p ${MOUNT} && mount -o rw ${quoted} ${MOUNT} && test -d ${MOUNT}/etc`, { timeout: 60 }),
        'mounting the root',
    );
    try {
        if (payload !== undefined) {
            check(
                run(`tar -C ${MOUNT} -xf -`, { data: readFileSync(payload), timeout: 600 }),
                'unpacking the payload',
            );
            done.push(`payload ${basename(payload)}`);
        }
        if (debs.length > 0) {
            check(run(`mkdir -p ${MOUNT}${DEBS_DIR}`, { timeout: 30 }), 'creating the debs directory');
            for (const deb of debs) {
                const name = basename(deb);
                const data = readFileSync(deb);
                const target = shellQuote(`${MOUNT}${DEBS_DIR}/${name}`);
                check(run(`cat > ${target}`, { data, timeout: 600 }), `copying ${name}`);
                const remote = new TextDecoder()
                    .decode(check(run(`sha256sum ${target}`, { timeout: 120 }), `hashing ${name}`))
                    .split(/\s+/)[0];
                if (remote !== createHash('sha256').update(data).digest('hex')) {
                    throw new SdError(`${name} arrived damaged`);
                }
            }
            done.push(`${debs.length} debs in ${DEBS_DIR}`);
        }
    } finally {
        run(`sync; umount ${MOUNT}`, { timeout: 120 });
    }
    return done;
}

/** Runs one install: write, verify, extras; the status it ends in. */
export async function installJob(
    spec: Record<string, unknown>,
    options: { run?: Ssh; spawn?: WriterSpawn; say?: (text: string) => void } = {},
): Promise<JobStatus> {
    const run = options.run ?? ssh;
    const say = options.say ?? ((text: string) => console.log(text));
    const source = spec.image as ImageSource;
    const partition = String(spec.dest);
    const status: { state: 'done' | 'failed'; error?: string; [key: string]: unknown } = { state: 'failed' };
    try {
        say(`writing ${source.size >> 20} MiB to ${partition}`);
        const sent = await writeImage(source, partition, HOST, options.spawn, say);
        if (source.sha256 !== undefined && sent !== source.sha256) {
            throw new SdError(`the image does not match its sums: ${sent}`);
        }
        say('reading the partition back');
        const command = `head -c ${source.size} ${shellQuote(partition)} | sha256sum`;
        const written = new TextDecoder()
            .decode(check(run(command, { timeout: 1800 }), 'reading back'))
            .split(/\s+/)[0] as string;
        status.sha256 = written;
        status.verified = written === sent;
        if (written !== sent) throw new SdError(`read back ${written}, sent ${sent}`);
        status.extras = finishRoot(spec, run);
        status.state = 'done';
    } catch (error) {
        status.error = (error as Error).message;
        status.state = 'failed';
    }
    say(`${String(status.state)}: ${String(status.error ?? partition)}`);
    return status;
}

/** The worker of the job directory: runs the install and always leaves a status.json. */
export async function runInstallJob(
    directory: string,
    options: { run?: Ssh; spawn?: WriterSpawn; say?: (text: string) => void } = {},
): Promise<number> {
    const spec = JSON.parse(readFileSync(join(directory, 'spec.json'), 'utf8')) as Record<string, unknown>;
    const status = await installJob(spec, options);
    writeFileSync(join(directory, 'status.json'), JSON.stringify(status));
    return status.state === 'done' ? 0 : 1;
}
