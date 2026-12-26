// Opens the recovery of a phone for this computer, and runs a package in it with nobody at the phone.
//
// `core/src/porting/open-recovery.ts` says how the image is made. It is started from memory, so nothing is
// written: the next restart brings the closed recovery back.

import GLib from 'gi://GLib';
import { statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

import {
    InstallError,
    UPDATER,
    UPDATER_SCRIPT,
    _,
    fmt,
    openRecoveryImage,
    plainRows,
    readUpdater,
    updaterCommand,
} from '@phone-bench/core';
import type { OpenedRecovery, Packing } from '@phone-bench/core';

import type { ProgramResult } from '../program.js';
import { zipEntries } from '../zip.js';
import { requireSpace } from './download.js';
import { ImageFileSource } from './image-file.js';
import { withRoot } from './partitions.js';
import type { SeenPhone } from './phones.js';
import {
    BOOTLOADER,
    COMMAND_MS,
    WRITE_MS,
    lastWords,
    runUncut,
    waitForPhone,
    waitUntilGone,
} from './restart.js';
import type { Followed } from './restart.js';
import type { SystemsContext } from './seams.js';
import { archiveReader } from './unpack.js';

const RECOVERY_MS = 2 * 60_000;
/** What the program and the scripts of a package need besides the package. */
const SPARE_MEMORY = 64 * 1024 * 1024;
const DIRECTORY = '/tmp/phone-bench';
const PACKAGE = 'package.zip';

const packing: Packing = {
    gunzip: (bytes) => new Uint8Array(gunzipSync(bytes)),
    gzip: (bytes) => new Uint8Array(gzipSync(bytes)),
    sha1: (pieces) => {
        const sum = new GLib.Checksum(GLib.ChecksumType.SHA1);
        for (const piece of pieces) if (piece.length > 0) sum.update(piece);
        return Uint8Array.from(sum.get_string().match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
    },
};

/** Writes the opened form of a recovery into `directory`. Refuses one the bench cannot open. */
export function makeOpenRecovery(
    context: SystemsContext,
    recovery: string,
    directory: string,
): { readonly path: string; readonly erasable: OpenedRecovery['erasable'] } {
    const source = new ImageFileSource(recovery);
    try {
        requireSpace(context, source.bytes);
        const { image, erasable } = openRecoveryImage(source, context.adbKey(), packing);
        const path = join(directory, 'open-recovery.img');
        writeFileSync(path, image, { mode: 0o600 });
        return { path, erasable };
    } finally {
        source.close();
    }
}

/** Refuses a package only the recovery itself can install: the ones for phones with slots bring no program. */
export async function requireUpdater(archive: string, name: string): Promise<void> {
    const entries = await zipEntries(archiveReader(archive), statSync(archive).size);
    const count = (wanted: string): number => entries.filter((entry) => entry.name === wanted).length;
    // Two files of one name: the one the bench reads and the one that runs could differ.
    if (count(UPDATER) > 1 || count(UPDATER_SCRIPT) > 1) {
        throw new InstallError(
            fmt(_('{file} holds two installers under one name; the file is not used'), { file: name }),
        );
    }
    if (count(UPDATER) === 1) return;
    throw new InstallError(
        fmt(_('{file} brings no installer of its own; only the recovery can install it'), { file: name }),
    );
}

/** Starts an opened recovery on a phone in its bootloader and waits for it. */
export async function startOpenRecovery(
    followed: Followed,
    phone: SeenPhone,
    image: string,
): Promise<SeenPhone> {
    const answer = await runUncut(followed.context, ['fastboot', '-s', phone.target, 'boot', image]);
    // Some phones leave before they answer: only one that stays did not take the image.
    await waitUntilGone(followed, phone, answer.ok ? '' : lastWords(answer));
    const back = (await waitForPhone(
        followed,
        RECOVERY_MS,
        (seen) =>
            seen !== undefined &&
            seen.problem === undefined &&
            (seen.facts.link === 'recovery' || BOOTLOADER.includes(seen.facts.link)),
        _('the phone did not come back in its recovery'),
    )) as SeenPhone;
    if (back.facts.link === 'recovery') return back;
    throw new InstallError(_('the phone came back into its bootloader instead of the recovery'));
}

const noRoot = (): Promise<never> =>
    Promise.reject(new InstallError(_('the recovery started, but it gives this computer no root')));

/** Refuses a phone whose recovery is not open, or has not enough memory for a package of this size. */
export async function requireOpen(context: SystemsContext, phone: SeenPhone, bytes: number): Promise<void> {
    await withRoot(context, phone, () => requireMemory(context, phone, bytes), noRoot);
}

/** The package lies in memory: nothing else of the phone is certain to be there. */
async function requireMemory(context: SystemsContext, { target }: SeenPhone, bytes: number): Promise<void> {
    const { stdout } = await context.adb.run(['-s', target, 'shell', 'df -k /tmp'], {
        timeoutMs: COMMAND_MS,
    });
    const free = /\s\d+\s+\d+\s+(\d+)\s+\d+%/.exec(stdout)?.[1];
    if (free !== undefined && Number(free) * 1024 >= bytes + SPARE_MEMORY) return;
    throw new InstallError(_('the recovery has not enough memory for this file'));
}

export interface Package {
    readonly path: string;
    readonly sha256: string;
}

/**
 * Runs a package as the recovery does, but without its look at the signature: the caller has checked the
 * file, or the person knows that nobody has. Returns what the installer said. `without` runs, or it throws,
 * when the recovery is not open; `running` right before the installer begins.
 */
export function runPackage(
    context: SystemsContext,
    phone: SeenPhone,
    { path, sha256 }: Package,
    running: () => void = () => undefined,
    without: () => Promise<readonly string[]> = noRoot,
): Promise<readonly string[]> {
    const work = async (asRoot: (command: string) => string): Promise<readonly string[]> => {
        const adb = (args: readonly string[], timeoutMs: number): Promise<ProgramResult> =>
            context.adb.run(['-s', phone.target, ...args], { timeoutMs, ownSession: true });
        const shell = (command: string, timeoutMs: number = COMMAND_MS): Promise<ProgramResult> =>
            adb(['shell', asRoot(command)], timeoutMs);
        const clean = `rm -rf ${DIRECTORY}`;
        await shell(`${clean} && mkdir -m 700 ${DIRECTORY}`);
        try {
            await requireMemory(context, phone, statSync(path).size);
            const sent = await adb(['push', path, `${DIRECTORY}/${PACKAGE}`], WRITE_MS);
            if (!sent.ok) throw new InstallError(lastWords(sent) || _('the recovery refused the file'));
            // Also a file that changed on this computer since it was checked ends here.
            const copy = await shell(`sha256sum ${DIRECTORY}/${PACKAGE}`, WRITE_MS);
            if (copy.stdout.trim().split(/\s/)[0] !== sha256) {
                throw new InstallError(
                    _('the file on the phone is not the one that was checked; nothing was run'),
                );
            }
            running();
            const answer = await shell(updaterCommand(DIRECTORY, PACKAGE), WRITE_MS);
            const { status, lines } = readUpdater(answer.stdout);
            if (status === 0) return lines;
            const words = [...lines, ...plainRows(answer.stderr)];
            throw new InstallError(
                [
                    status === undefined
                        ? _('the installer of the file did not come to its end')
                        : fmt(
                              _(
                                  'the installer of the file ended with status {status}; the phone stays in its recovery',
                              ),
                              { status },
                          ),
                    ...words.slice(-6),
                ].join('\n'),
            );
        } finally {
            await shell(clean);
        }
    };
    return withRoot(context, phone, work, without);
}
