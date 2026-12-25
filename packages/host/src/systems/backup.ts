// Saves the partitions that exist only in this phone. Reads the phone, never writes it.
//
// ROOT. Only root may read a partition. The bench takes what the phone offers: a shell
// that is root already (a recovery), `adb root` (a system with rooted debugging), or
// `su`, for which the phone may ask the person. The system of a maker offers none.
//
// PRIVATE. The files hold the IMEI and the serial. They stay on this computer, only
// their owner may read them, and nothing of them goes into a report.

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { InstallError, LeaseBusy, _, cleanText, fmt, uniqueKind } from '@phone-bench/core';
import type { BackupPart, PhoneBackup } from '@phone-bench/core';

import { readPrivate, writePrivate } from '../private-files.js';
import type { ProgramResult } from '../program.js';
import type { StoredBackup } from './api.js';
import { Sha256, hashInto } from './files.js';
import { portHolder, portLease, readPhones } from './phones.js';
import type { SeenPhone } from './phones.js';
import { messageOf } from './seams.js';
import type { SystemsContext } from './seams.js';

const SECOND = 1000;
const ASK_MS = 10 * SECOND;
/** The phone may ask the person whether the bench gets root. */
const SU_MS = 40 * SECOND;
const READ_MS = 10 * 60 * SECOND;
/** `adb root` and `adb unroot` restart the adb of the phone. */
const RESTART_MS = 30 * SECOND;
const POLL_MS = 500;

/** The known ones have 64 MB at most. A larger one is no data of this kind. */
const LARGEST = 256 * 1024 * 1024;
const SPARE_BYTES = 200 * 1024 * 1024;
const ATTEMPTS = 3;
const MANIFEST = 'backup.json';

/** The sizes and the names. One program per partition would take the phone 5 s for each directory. */
const LIST =
    'cat /proc/partitions; ls -l /dev/block/by-name/ /dev/block/bootdevice/by-name/ /dev/block/platform/*/by-name/ /dev/block/platform/*/*/by-name/ 2>/dev/null';

/** Runs a command as root. No command in here holds a single quote. */
type AsRoot = (command: string) => string;

const isRoot = ({ stdout }: ProgramResult): boolean => stdout.trim().split(/\s+/).at(-1) === '0';

const noRoot = (): InstallError =>
    new InstallError(
        _(
            'the phone does not let the bench read these partitions. LineageOS allows it with "Rooted debugging" in the developer options, or in its recovery with "Advanced" and "Enable ADB". The system of the maker does not allow it.',
        ),
    );

/** Gets root, runs `work` and gives root back. */
async function withRoot<T>(
    context: SystemsContext,
    { target }: SeenPhone,
    work: (asRoot: AsRoot) => Promise<T>,
): Promise<T> {
    const adb = (args: readonly string[], timeoutMs = ASK_MS): Promise<ProgramResult> =>
        context.adb.run(['-s', target, ...args], { timeoutMs });
    const id = (): Promise<ProgramResult> => adb(['shell', 'id -u']);
    const waitFor = async (done: (answer: ProgramResult) => boolean): Promise<boolean> => {
        const end = context.clock.now() + RESTART_MS;
        while (context.clock.now() < end) {
            await context.clock.sleep(POLL_MS);
            if (done(await id())) return true;
        }
        return false;
    };
    const plain: AsRoot = (command) => command;

    if (isRoot(await id())) return work(plain);
    const { stdout, stderr } = await adb(['root'], ASK_MS);
    if (/restarting adbd as root/.test(stdout + stderr)) {
        try {
            if (await waitFor(isRoot)) return await work(plain);
        } finally {
            await adb(['unroot'], ASK_MS);
            // The next command must not meet a phone that is just away.
            await waitFor((answer) => answer.ok && !isRoot(answer));
        }
    }
    if (isRoot(await adb(['shell', "su -c 'id -u'"], SU_MS))) return work((command) => `su -c '${command}'`);
    throw noRoot();
}

interface Found {
    readonly partition: string;
    readonly path: string;
    readonly bytes: number;
}

/** The partitions to save, from the answer to `LIST`. */
export function parsePartitions(stdout: string): Found[] {
    const sizes = new Map<string, number>();
    const found = new Map<string, Found>();
    for (const line of stdout.split(/\r?\n/)) {
        const size = /^\s*\d+\s+\d+\s+(\d+)\s+(\S+)\s*$/.exec(line);
        if (size !== null) sizes.set(size[2] ?? '', Number(size[1]) * 1024);
        // Both names go into a command for root or a file name: only plain ones pass.
        const link = /\s([\w-]+) -> \/dev\/block\/([\w-]+)$/.exec(line);
        if (link === null) continue;
        const [, partition = '', device = ''] = link;
        const bytes = sizes.get(device) ?? 0;
        if (uniqueKind(partition) === undefined || bytes === 0 || bytes > LARGEST) continue;
        found.set(partition, { partition, path: `/dev/block/${device}`, bytes });
    }
    return [...found.values()];
}

/** The hash of that many zeros. */
function emptyHash(bytes: number): string {
    const hash = new Sha256();
    const piece = new Uint8Array(1024 * 1024);
    for (let left = bytes; left > 0; left -= piece.length) {
        hash.update(left < piece.length ? piece.subarray(0, left) : piece);
    }
    return hash.hex();
}

async function savePart(
    context: SystemsContext,
    target: string,
    asRoot: AsRoot,
    { partition, path, bytes }: Found,
    file: string,
): Promise<BackupPart> {
    const adb = (verb: string, command: string, stdoutPath?: string): Promise<ProgramResult> =>
        context.adb.run(['-s', target, verb, asRoot(command)], {
            timeoutMs: READ_MS,
            // The phone decides how much it sends; it must not fill the disk.
            ...(stdoutPath !== undefined && { stdoutPath, maxFileBytes: bytes }),
        });
    let sha256 = '';
    let changing = true;
    for (let attempt = 0; changing && attempt < ATTEMPTS; attempt += 1) {
        const read = await adb('exec-out', `cat ${path}`, file);
        const { size } = statSync(file);
        // At the limit the program is killed, with exactly the right size on the disk.
        if (size > bytes || (read.status === -1 && size === bytes)) {
            throw new InstallError(_('the phone sent more than this partition holds'));
        }
        if (!read.ok || size !== bytes) {
            throw new InstallError(
                read.stderr.trim() || fmt(_('only {size} of {bytes} bytes arrived'), { size, bytes }),
            );
        }
        sha256 = (await hashInto(new Sha256(), file)).hex();
        const said = /^[0-9a-f]{64}/.exec((await adb('shell', `sha256sum ${path}`)).stdout.trim())?.[0];
        if (said === undefined) throw new InstallError(_('the phone cannot say whether the copy is right'));
        changing = said !== sha256;
    }
    const empty = sha256 === emptyHash(bytes);
    if (empty) rmSync(file);
    return { partition, kind: uniqueKind(partition) ?? 'identity', bytes, sha256, empty, changing };
}

export interface BackupOptions {
    readonly onPart?: (partition: string, index: number, count: number) => void;
    /** Throws to stop between two partitions. */
    readonly checkCancelled?: () => void;
}

/** Saves a phone the caller has leased, inside a session of adb. */
export async function saveUnique(
    context: SystemsContext,
    phone: SeenPhone,
    options: BackupOptions = {},
): Promise<StoredBackup> {
    const { facts, match, target } = phone;
    const codename = match.kind === 'exact' ? match.model.codename : (facts.names[0] ?? 'phone');
    const createdAt = new Date().toISOString();
    const id = `${createdAt.replace(/\D/g, '').slice(0, 17)}-${codename.replace(/[^\w-]+/g, '_')}`;
    const root = context.backupsRoot;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const staging = join(root, `${id}.partial`);
    // adb names the phone by its serial when it loses it.
    const secrets = [target, facts.serial ?? ''].filter(Boolean);
    const clean = (error: unknown): string => cleanText(messageOf(error), secrets);
    return withRoot(context, phone, async (asRoot) => {
        const listed = await context.adb.run(['-s', target, 'shell', asRoot(LIST)], { timeoutMs: ASK_MS });
        const found = parsePartitions(listed.stdout);
        if (found.length === 0) {
            throw new InstallError(_('the phone names no partition the bench knows as its own data'));
        }
        const needed = found.reduce((sum, { bytes }) => sum + bytes, SPARE_BYTES);
        if (context.freeBytes(root) < needed) {
            throw new InstallError(_('there is not enough space on this computer for the backup'));
        }
        mkdirSync(staging, { mode: 0o700 });
        try {
            const parts: BackupPart[] = [];
            const failed: { partition: string; error: string }[] = [];
            for (const [index, one] of found.entries()) {
                options.checkCancelled?.();
                options.onPart?.(one.partition, index, found.length);
                const file = join(staging, `${one.partition}.img`);
                try {
                    parts.push(await savePart(context, target, asRoot, one, file));
                } catch (error) {
                    rmSync(file, { force: true });
                    failed.push({ partition: one.partition, error: clean(error) });
                }
            }
            if (parts.every(({ empty }) => empty)) {
                throw new InstallError(
                    failed[0]?.error ?? _('all partitions with data of its own are empty'),
                );
            }
            const backup: PhoneBackup = { codename, serial: facts.serial ?? '', createdAt, parts, failed };
            writePrivate(join(staging, MANIFEST), JSON.stringify(backup, null, 2));
            const path = join(root, id);
            renameSync(staging, path);
            return { id, path, backup };
        } finally {
            rmSync(staging, { recursive: true, force: true });
        }
    });
}

/** See `SystemsBackend.backup`. */
export async function backupPhone(
    context: SystemsContext,
    port: string,
    options: BackupOptions = {},
): Promise<StoredBackup> {
    const holder = portHolder(context, port);
    if (holder !== null) throw new LeaseBusy(fmt(_('another run uses the phone: {holder}'), { holder }));
    return context.adb.session(() =>
        context.lease(portLease(port), 'phone-bench system-backup', async () => {
            const [phone] = await readPhones(context, new Set([port]));
            if (phone === undefined) {
                throw new InstallError(fmt(_('there is no phone at the USB port {port}'), { port }));
            }
            if (phone.problem !== undefined) throw new InstallError(phone.problem);
            if (!canAsk(phone)) {
                throw new InstallError(
                    _('a backup needs the running system or the recovery; the phone is in another mode now'),
                );
            }
            return saveUnique(context, phone, options);
        }),
    );
}

/** Whether the phone is in a mode with a shell. */
export const canAsk = ({ facts }: Pick<SeenPhone, 'facts'>): boolean =>
    facts.link === 'adb' || facts.link === 'recovery';

/** The newest first. A directory without a readable description is left out. */
export function listBackups({ backupsRoot }: Pick<SystemsContext, 'backupsRoot'>): StoredBackup[] {
    if (!existsSync(backupsRoot)) return [];
    const backups: StoredBackup[] = [];
    for (const id of readdirSync(backupsRoot)) {
        if (id.endsWith('.partial')) continue;
        const path = join(backupsRoot, id);
        try {
            const backup = JSON.parse(readPrivate(join(path, MANIFEST)) ?? '') as PhoneBackup;
            if (typeof backup.createdAt === 'string') backups.push({ id, path, backup });
        } catch {
            continue;
        }
    }
    return backups.sort((a, b) => b.backup.createdAt.localeCompare(a.backup.createdAt));
}

/** Whether this phone was saved before. A phone without a serial never counts as saved. */
export const isBackedUp = (
    context: Pick<SystemsContext, 'backupsRoot'>,
    serial: string | undefined,
): boolean => !!serial && listBackups(context).some(({ backup }) => backup.serial === serial);
