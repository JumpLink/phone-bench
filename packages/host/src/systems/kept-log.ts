// The log a kernel left in memory for the next start (`/sys/fs/pstore`), and the store of the tries.
//
// Reads the phone only. The log is there when both kernels use the same memory for it, so none is a
// normal answer. What names the one phone is taken out before a file is written for good.

import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { InstallError, _, cleanKeptLog, cleanText, fmt, isKeptLog, kernelLine } from '@phone-bench/core';
import type { BootTry, FetchedLog } from '@phone-bench/core';

import { writePrivate } from '../private-files.js';
import type { StoredTry } from './api.js';
import { ASK_MS, captureId, readText, withPhone, withRoot } from './partitions.js';
import type { SeenPhone } from './phones.js';
import { messageOf } from './seams.js';
import type { SystemsContext } from './seams.js';

const PSTORE = '/sys/fs/pstore';
/** The memory a phone keeps for it has 4 MB at most. */
const LARGEST = 16 * 1024 * 1024;
const READ_MS = 60_000;
const MANIFEST = 'try.json';

export interface KeptLogs {
    readonly logs: readonly string[];
    readonly notes: readonly string[];
}

/** How to get the log later. */
export const laterHint = (): string =>
    _('When its Android runs again, system-try --log fetches the kept log of the kernel, if there is one.');

/** The line the running kernel names itself with. */
export async function runningKernel(
    context: SystemsContext,
    { target }: SeenPhone,
): Promise<string | undefined> {
    const { stdout } = await context.adb.run(['-s', target, 'shell', 'cat /proc/version'], {
        timeoutMs: ASK_MS,
    });
    return kernelLine(stdout);
}

/**
 * Fetches the kept log into `directory`, inside a session of adb with the phone leased. `usual` is the
 * kernel of the installed system: a log of that one is not the log of an image.
 */
export async function fetchKeptLogs(
    context: SystemsContext,
    phone: SeenPhone,
    directory: string,
    { usual, secrets = [] }: { readonly usual?: string; readonly secrets?: readonly string[] },
): Promise<KeptLogs> {
    const { target, facts } = phone;
    // adb names the phone by its serial when it loses it.
    const own = [...secrets, target, facts.serial ?? ''].filter(Boolean);
    return withRoot(context, phone, async (asRoot) => {
        const listed = await context.adb.run(['-s', target, 'shell', asRoot(`ls ${PSTORE}/`)], {
            timeoutMs: ASK_MS,
        });
        if (!listed.ok) {
            throw new InstallError(
                cleanText(listed.stderr.trim(), own) || _('the phone does not let the bench read this'),
            );
        }
        const logs: string[] = [];
        const notes: string[] = [];
        for (const name of listed.stdout.split(/\s+/).filter(isKeptLog)) {
            const path = join(directory, `${name}.txt`);
            const command = asRoot(`cat ${PSTORE}/${name}`);
            const { text, result } = await readText(
                (options) => context.adb.run(['-s', target, 'shell', command], options),
                { path: `${path}.raw`, maxBytes: LARGEST, timeoutMs: READ_MS },
            );
            if (text.trim() === '') {
                const reason = cleanText(result.stderr.trim(), own) || _('it is empty or too large');
                notes.push(fmt(_('{name} was not saved: {reason}'), { name, reason }));
                continue;
            }
            writePrivate(path, cleanKeptLog(text, own));
            logs.push(`${name}.txt`);
            const kernel = kernelLine(text);
            if (kernel !== undefined && kernel === usual) {
                notes.push(
                    fmt(_('{name} comes from the kernel of the installed system, not from the image.'), {
                        name,
                    }),
                );
            }
        }
        if (logs.length === 0 && notes.length === 0) {
            notes.push(
                _(
                    'The phone kept no log. That is normal when the two kernels do not use the same memory for it.',
                ),
            );
        }
        return { logs, notes };
    });
}

/** Makes one directory of the store: `work` fills it and returns the record, or undefined for none. */
export async function storeTry<T extends BootTry | FetchedLog>(
    context: SystemsContext,
    id: string,
    work: (directory: string) => Promise<{ readonly record: T; readonly keep: boolean }>,
): Promise<StoredTry<T>> {
    const root = context.triesRoot;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const staging = join(root, `${id}.partial`);
    mkdirSync(staging, { mode: 0o700 });
    try {
        const { record, keep } = await work(staging);
        if (!keep) return { id, record };
        writePrivate(join(staging, MANIFEST), JSON.stringify(record, null, 2));
        const path = join(root, id);
        renameSync(staging, path);
        return { id, path, record };
    } finally {
        rmSync(staging, { recursive: true, force: true });
    }
}

/** See `SystemsBackend.keptLog`. */
export const keptLog = (context: SystemsContext, port: string): Promise<StoredTry<FetchedLog>> =>
    withPhone(context, port, 'phone-bench system-try --log', async (phone) => {
        const { codename, createdAt, id } = captureId(phone);
        const usual = await runningKernel(context, phone);
        return storeTry(context, id, async (directory) => {
            const kept = await fetchKeptLogs(context, phone, directory, { ...(usual && { usual }) });
            return { record: { codename, createdAt, ...kept }, keep: kept.logs.length > 0 };
        });
    });

/** The same for the end of a try, where a log that cannot be read is only a note. */
export async function tryKeptLogs(...given: Parameters<typeof fetchKeptLogs>): Promise<KeptLogs> {
    const [, { target, facts }, , { secrets = [] }] = given;
    try {
        return await fetchKeptLogs(...given);
    } catch (error) {
        const own = [...secrets, target, facts.serial ?? ''].filter(Boolean);
        return {
            logs: [],
            notes: [
                fmt(_('The kept log was not fetched: {reason}'), {
                    reason: cleanText(messageOf(error), own),
                }),
                laterHint(),
            ],
        };
    }
}
