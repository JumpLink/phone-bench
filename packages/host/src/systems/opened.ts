// Work in a recovery the bench opens for it: from the plan to the restart.
//
// `open-recovery.ts` makes and starts the image. This file follows the phone: the same one the whole way, and
// nothing private in what an error says.

import { copyFileSync, existsSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import {
    InstallError,
    UsageError,
    _,
    cleanText,
    fmt,
    matchAgain,
    rememberPhone,
    requireModel,
} from '@phone-bench/core';
import type { PhoneModel } from '@phone-bench/core';

import { zipEntries, zipMember } from '../zip.js';
import type { DetectedPhone, PackageOptions } from './api.js';
import { storedImage } from './boot-check.js';
import { captureOf } from './boot-try.js';
import { keepAwake } from './computer.js';
import { sha256Of } from './files.js';
import { makeOpenRecovery, startOpenRecovery } from './open-recovery.js';
import { readPhones } from './phones.js';
import type { SeenPhone } from './phones.js';
import { workDirectory } from './prepare.js';
import {
    plannedBootloader,
    plannedPhone,
    requireFree,
    requireSameSerial,
    sendRestart,
    socketPorts,
    withModel,
} from './restart.js';
import type { Followed } from './restart.js';
import { messageOf } from './seams.js';
import type { SystemsContext } from './seams.js';
import { archiveReader } from './unpack.js';

/** The recovery inside a zip of LineageOS for a phone without slots. */
const MEMBER = 'recovery.img';
/** No phone has a recovery partition of more. */
const LARGEST_RECOVERY = 256 * 1024 * 1024;

export const requireFile = (path: string): string => {
    const file = resolve(path);
    if (existsSync(file) && statSync(file).isFile()) return file;
    throw new UsageError(fmt(_('there is no file {path}'), { path }));
};

/** The checksum somebody gave, in the form the bench compares. */
export function givenSha256(given: string | undefined): string | undefined {
    const wanted = given?.trim().toLowerCase();
    if (wanted === undefined || /^[0-9a-f]{64}$/.test(wanted)) return wanted;
    throw new UsageError(_('a SHA-256 has 64 characters from 0 to 9 and a to f'));
}

/** The checksum of a file, which has to be the one somebody gave. */
export async function checkedSha256(file: string, wanted: string | undefined): Promise<string> {
    const sha256 = await sha256Of(file);
    if (wanted === undefined || wanted === sha256) return sha256;
    throw new InstallError(
        fmt(_('the checksum of {file} is wrong; the file is not used'), { file: basename(file) }),
    );
}

export const requireBattery = ({ facts }: Pick<DetectedPhone, 'facts'>): void => {
    if (facts.batteryOk === false) {
        throw new InstallError(_('the battery is too low; charge the phone first'));
    }
};

/** The recovery in the newest capture of this phone. */
export function capturedRecovery(context: SystemsContext, codename: string): string {
    const path = storedImage(captureOf(context, codename), 'recovery');
    if (path !== undefined) return path;
    throw new InstallError(
        _('the capture of this phone has no recovery; give the recovery image of the installed system'),
    );
}

const isZip = (path: string): boolean => path.toLowerCase().endsWith('.zip');

/** Whether a zip has a file of this name, and only one: with two nobody could say which one counts. */
export async function holdsOnce(zip: string, member: string): Promise<boolean> {
    const entries = await zipEntries(archiveReader(zip), statSync(zip).size);
    return entries.filter(({ name }) => name === member).length === 1;
}

/** The file with the recovery to open: the one somebody gave, the zip of the Android, or the capture. */
export async function recoveryFor(
    context: SystemsContext,
    codename: string,
    given: string | undefined,
    zip: string | undefined,
): Promise<string> {
    if (given !== undefined) return requireFile(given);
    if (zip !== undefined && isZip(zip) && (await holdsOnce(zip, MEMBER))) return zip;
    return capturedRecovery(context, codename);
}

/**
 * Makes the opened recovery of an image, or of a zip that holds one, for as long as `work` runs. `sha256` is
 * that of the image; `work` gets it back.
 */
export async function withOpened<T>(
    context: SystemsContext,
    recovery: string,
    sha256: string | undefined,
    work: (image: string, directory: string, sha256: string) => Promise<T>,
): Promise<T> {
    const directory = workDirectory(context);
    try {
        // A copy: the file can change while the question is open.
        const copy = join(directory, 'recovery.img');
        if (existsSync(recovery)) {
            if (isZip(recovery)) {
                const bytes = await zipMember(
                    archiveReader(recovery),
                    statSync(recovery).size,
                    MEMBER,
                    LARGEST_RECOVERY,
                );
                writeFileSync(copy, bytes, { mode: 0o600 });
            } else copyFileSync(recovery, copy);
        }
        const found = existsSync(copy) ? await sha256Of(copy) : '';
        if (found === '' || (sha256 !== undefined && found !== sha256)) {
            throw new InstallError(_('the image changed since it was checked; run the command again'));
        }
        return await work(makeOpenRecovery(context, copy, directory).path, directory, found);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

export interface OpenedRun {
    readonly model: PhoneModel;
    readonly port: string;
    readonly recovery: string;
    readonly recoverySha256: string;
    /** The phone stays in its recovery afterwards. */
    readonly stay: boolean;
    /** Who holds the lease, and what the computer stays awake for. */
    readonly purpose: string;
    readonly reason: string;
}

export interface OpenedWork {
    readonly phone: SeenPhone;
    /** An empty directory on this computer, gone afterwards. */
    readonly directory: string;
    /** Call it right before the first change to the phone: from then on nobody can cancel. */
    readonly begin: () => void;
    /** Starts the opened recovery once more, for a kernel that has to read the partition table again. */
    readonly reopen: () => Promise<SeenPhone>;
}

/**
 * Opens the recovery of the phone and does the work in it. `work` runs `without`, or fails, when it finds no
 * root: that happens in a recovery that ran before the bench came.
 */
export async function inOpenRecovery<T>(
    context: SystemsContext,
    { model, port, recovery, recoverySha256, stay, purpose, reason }: OpenedRun,
    { onEvent, cancelled }: Pick<PackageOptions, 'onEvent' | 'cancelled'>,
    work: (opened: OpenedWork, without?: () => Promise<T>) => Promise<T>,
): Promise<{ readonly result: T; readonly clean: (text: string) => string }> {
    requireFree(context, port);
    const secrets = new Set<string>();
    const run = async (image: string, directory: string): Promise<T> => {
        const ports = socketPorts(context, port);
        let running = false;
        const followed: Followed = {
            context,
            look: async () => {
                const [phone] = await readPhones(context, ports);
                for (const secret of [phone?.facts.serial, phone?.target]) if (secret) secrets.add(secret);
                return phone;
            },
            checkCancelled: () => {
                if (!running && cancelled?.() === true) {
                    throw new InstallError(_('cancelled; nothing was written to the phone'));
                }
            },
        };
        const begin = (): void => {
            followed.checkCancelled?.();
            running = true;
            onEvent?.({ kind: 'run' });
        };
        const first = await plannedPhone(followed, model);
        requireBattery(first);
        const open = async (from: SeenPhone): Promise<SeenPhone> => {
            const phone = await plannedBootloader(followed, model, from, ports, () =>
                onEvent?.({ kind: 'bootloader' }),
            );
            requireBattery(phone);
            followed.checkCancelled?.();
            onEvent?.({ kind: 'open' });
            const opened = await startOpenRecovery(followed, phone, image);
            const known = rememberPhone(first.match, first.facts, [...ports]);
            requireModel(model, matchAgain(known, opened, context.models));
            requireSameSerial(phone, opened);
            return opened;
        };
        const workWith = (phone: SeenPhone, without?: () => Promise<T>): Promise<T> =>
            work({ phone, directory, begin, reopen: () => open(phone) }, without);
        const openAndWork = async (): Promise<T> => workWith(await open(first));
        // A recovery that is open already, from the work before, still has in memory what that left there.
        const result =
            first.facts.link === 'recovery' ? await workWith(first, openAndWork) : await openAndWork();
        if (!stay) {
            onEvent?.({ kind: 'restart' });
            await sendRestart(followed);
        }
        return result;
    };
    try {
        const result = await withOpened(context, recovery, recoverySha256, (image, directory) =>
            keepAwake(context, reason, () =>
                withModel(context, { codename: model.codename, port }, purpose, () => run(image, directory)),
            ),
        );
        return { result, clean: (text) => cleanText(text, [...secrets]) };
    } catch (error) {
        if (!(error instanceof InstallError)) throw error;
        throw new InstallError(cleanText(messageOf(error), [...secrets, context.cacheRoot]));
    }
}
