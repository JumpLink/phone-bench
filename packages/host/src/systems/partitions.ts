// Reads partitions of a phone: gets root, lists them, copies one and compares the copy.
//
// ROOT. Only root may read a partition. The bench takes what the phone offers: a shell
// that is root already (a recovery), `adb root` (a system with rooted debugging), or
// `su`, for which the phone may ask the person. The system of a maker offers none.

import { readFileSync, rmSync, statSync } from 'node:fs';

import { InstallError, _, fmt } from '@phone-bench/core';

import type { ProgramOptions, ProgramResult } from '../program.js';
import { Sha256, hashInto } from './files.js';
import { portLease, readPhones } from './phones.js';
import type { SeenPhone } from './phones.js';
import { requireFree } from './restart.js';
import type { SystemsContext } from './seams.js';

const SECOND = 1000;
export const ASK_MS = 10 * SECOND;
/** The phone may ask the person whether the bench gets root. */
const SU_MS = 40 * SECOND;
export const READ_MS = 10 * 60 * SECOND;
/** `adb root` and `adb unroot` restart the adb of the phone. */
const RESTART_MS = 30 * SECOND;
const POLL_MS = 500;
const ATTEMPTS = 3;

/** The sizes and the names. One program per partition would take the phone 5 s for each directory. */
export const LIST =
    'cat /proc/partitions; ls -l /dev/block/by-name/ /dev/block/bootdevice/by-name/ /dev/block/platform/*/by-name/ /dev/block/platform/*/*/by-name/ /dev/block/mapper/ 2>/dev/null';

/** Runs a command as root. No command in here holds a single quote. */
export type AsRoot = (command: string) => string;

const isRoot = ({ stdout }: ProgramResult): boolean => stdout.trim().split(/\s+/).at(-1) === '0';

const noRoot = (): InstallError =>
    new InstallError(
        _(
            'the phone does not let the bench read these partitions. LineageOS allows it with "Rooted debugging" in the developer options, or in its recovery with "Advanced" and "Enable ADB". The system of the maker does not allow it.',
        ),
    );

/** adb itself speaks, not the phone: it is away for a moment, for example while Android sets up its USB again. */
const AWAY =
    /\b(?:device|transport)\b.*(?:not found|offline|still )|no devices|\bclosed\b|connection reset|protocol fault/i;
const isAway = ({ ok, status, stdout, stderr }: ProgramResult): boolean =>
    status === -1 || (ok ? stdout.trim() === '' : AWAY.test(stdout + stderr));
const RESTARTS = /restarting adbd as root|already running as root/;
/** What adbd says when it will not, in a build of the maker and with "Rooted debugging" off. */
const REFUSES = /cannot run as root|disabled by system setting/i;

/** Gets root, runs `work` and gives root back. Where there is no root `without` runs, or it throws. */
export async function withRoot<T>(
    context: SystemsContext,
    { target }: SeenPhone,
    work: (asRoot: AsRoot) => Promise<T>,
    without: () => Promise<T> = () => Promise.reject(noRoot()),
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
    /** Asks until something other than "no answer" comes, or the time is up. */
    const insist = async (
        ask: () => Promise<ProgramResult>,
        answered: (answer: ProgramResult) => boolean,
    ): Promise<ProgramResult> => {
        const end = context.clock.now() + RESTART_MS;
        for (;;) {
            const answer = await ask();
            if (answered(answer) || context.clock.now() >= end) return answer;
            await context.clock.sleep(POLL_MS);
        }
    };
    const plain: AsRoot = (command) => command;

    const first = await insist(id, (answer) => !isAway(answer));
    if (isAway(first)) throw new InstallError(_('the phone does not answer; check the cable and try again'));
    if (isRoot(first)) return work(plain);
    const said = ({ stdout, stderr }: ProgramResult): string => stdout + stderr;
    const root = await insist(
        () => adb(['root']),
        (answer) => RESTARTS.test(said(answer)) || REFUSES.test(said(answer)),
    );
    if (RESTARTS.test(said(root))) {
        try {
            if (await waitFor(isRoot)) return await work(plain);
        } finally {
            await adb(['unroot'], ASK_MS);
            // The next command must not meet a phone that is just away.
            await waitFor((answer) => answer.ok && !isRoot(answer));
        }
    }
    // A timeout is an answer here: the person at the phone did not agree.
    const su = await insist(
        () => adb(['shell', "su -c 'id -u'"], SU_MS),
        (answer) => answer.status === -1 || !AWAY.test(said(answer)),
    );
    if (isRoot(su)) return work((command) => `su -c '${command}'`);
    return without();
}

export interface Found {
    readonly partition: string;
    readonly path: string;
    readonly bytes: number;
}

/** The partitions with a name that is wanted, from the answer to `LIST`. */
export function parsePartitions(
    stdout: string,
    wanted: (partition: string) => boolean,
    largest: number,
): Found[] {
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
        if (!wanted(partition) || bytes === 0 || bytes > largest) continue;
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

export interface CopiedPartition {
    readonly partition: string;
    readonly bytes: number;
    readonly sha256: string;
    /** Only zeros: there is no file. */
    readonly empty: boolean;
    /** The phone wrote to it while it was read. */
    readonly changing: boolean;
}

/** Copies one partition into `file` and compares it with what the phone says about it. */
export async function copyPartition(
    context: SystemsContext,
    target: string,
    asRoot: AsRoot,
    { partition, path, bytes }: Found,
    file: string,
): Promise<CopiedPartition> {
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
    return { partition, bytes, sha256, empty, changing };
}

/**
 * The text a command prints, empty when it is longer than `maxBytes`. The phone decides how much it
 * sends, so it goes through the file `path` and not into the memory.
 */
export async function readText(
    run: (options: ProgramOptions) => Promise<ProgramResult>,
    { path, maxBytes, timeoutMs }: { path: string; maxBytes: number; timeoutMs: number },
): Promise<{ readonly text: string; readonly result: ProgramResult }> {
    try {
        const result = await run({ timeoutMs, stdoutPath: path, maxFileBytes: maxBytes });
        return { text: statSync(path).size < maxBytes ? readFileSync(path, 'utf8') : '', result };
    } finally {
        rmSync(path, { force: true });
    }
}

/** Whether the phone is in a mode with a shell. */
export const canAsk = ({ facts }: Pick<SeenPhone, 'facts'>): boolean =>
    facts.link === 'adb' || facts.link === 'recovery';

/** The name of something that is saved now. */
export function stampId(name: string): { createdAt: string; id: string } {
    const createdAt = new Date().toISOString();
    return { createdAt, id: `${createdAt.replace(/\D/g, '').slice(0, 17)}-${name.replace(/[^\w-]+/g, '_')}` };
}

/** The same for something from this phone. */
export function captureId({ match, facts }: SeenPhone): { codename: string; createdAt: string; id: string } {
    const codename = match.kind === 'exact' ? match.model.codename : (facts.names[0] ?? 'phone');
    return { codename, ...stampId(codename) };
}

/** Leases the phone at a port and hands it to `work`, when it is in a mode with a shell. */
export async function withPhone<T>(
    context: SystemsContext,
    port: string,
    purpose: string,
    work: (phone: SeenPhone) => Promise<T>,
): Promise<T> {
    requireFree(context, port);
    return context.adb.session(() =>
        context.lease(portLease(port), purpose, async () => {
            const [phone] = await readPhones(context, new Set([port]));
            if (phone === undefined) {
                throw new InstallError(fmt(_('there is no phone at the USB port {port}'), { port }));
            }
            if (phone.problem !== undefined) throw new InstallError(phone.problem);
            if (!canAsk(phone)) {
                throw new InstallError(
                    _('this needs the running system or the recovery; the phone is in another mode now'),
                );
            }
            return work(phone);
        }),
    );
}
