// Updates the Android in the partition `recovery` of a phone that has a Linux in `boot`.
//
// The order is what keeps the phone safe. All that can be refused is refused before the zip runs: the images are
// made and the Linux is saved by then. From the first change on nothing ends the run before the Linux is back.

import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import {
    InstallError,
    UPDATER,
    UPDATER_SCRIPT,
    _,
    fmt,
    isOwnPartition,
    requireAndroidUpdateConfirmation,
    requireLinuxBoot,
    requireNoOlder,
    requireSecondAndroid,
    requireUnlocked,
    updateWrites,
} from '@phone-bench/core';
import type { AndroidUpdatePlan, ImageSource, PhoneModel } from '@phone-bench/core';

import { zipMember } from '../zip.js';
import type { AndroidUpdateRequest, AndroidUpdateResult, DetectedPhone, PackageOptions } from './api.js';
import { isBackedUp } from './backup.js';
import { writeRecoveryImage } from './boot-for-recovery.js';
import { SPARE_BYTES, requireSpace } from './download.js';
import { Sha256, hashInto, sha256Of } from './files.js';
import { ImageFileSource } from './image-file.js';
import { DIRECTORY, requireUpdater, runPackage } from './open-recovery.js';
import {
    givenSha256,
    holdsOnce,
    inOpenRecovery,
    recoveryFor,
    requireBattery,
    requireFile,
    withOpened,
} from './opened.js';
import type { OpenedWork } from './opened.js';
import { LIST, copyPartition, parsePartitions, withRoot } from './partitions.js';
import type { AsRoot, Found } from './partitions.js';
import { COMMAND_MS, WRITE_MS, lastWords } from './restart.js';
import { messageOf } from './seams.js';
import type { SystemsContext } from './seams.js';
import { archiveReader } from './unpack.js';

const LARGEST_SCRIPT = 1024 * 1024;
const LARGEST_UPDATER = 32 * 1024 * 1024;
/** No phone has a start partition of more. */
const LARGEST_IMAGE = 256 * 1024 * 1024;
const ATTEMPTS = 3;
const RETRY_MS = 5000;
const SAVED = 'start-images';

const packing = { gunzip: (bytes: Uint8Array): Uint8Array => new Uint8Array(gunzipSync(bytes)) };

function withImage<T>(path: string, read: (image: ImageSource) => T): T {
    const image = new ImageFileSource(path);
    try {
        return read(image);
    } finally {
        image.close();
    }
}

const memberOf = (zip: string, name: string, largest: number): Promise<Uint8Array> =>
    zipMember(archiveReader(zip), statSync(zip).size, name, largest);

/** The partitions an update writes, or why the bench does not run it. */
async function writesOf(zip: string): Promise<readonly string[]> {
    const file = basename(zip);
    await requireUpdater(zip, file);
    const updater = new TextDecoder('latin1').decode(await memberOf(zip, UPDATER, LARGEST_UPDATER));
    // Only this program does what the script says. A program in shell does what it likes.
    if (updater.startsWith('#!') || !updater.includes('block_image_update')) {
        throw new InstallError(
            fmt(
                _('{file} is no update of an Android the bench can check: it brings an installer of its own'),
                {
                    file,
                },
            ),
        );
    }
    const script = new TextDecoder().decode(await memberOf(zip, UPDATER_SCRIPT, LARGEST_SCRIPT));
    const { partitions, unknown } = updateWrites(script);
    if (unknown.length > 0) {
        throw new InstallError(
            fmt(_('the bench cannot tell what {file} writes; its script uses: {names}'), {
                file,
                names: unknown.join(', '),
            }),
        );
    }
    const foreign = partitions.filter((name) => !isOwnPartition(name));
    if (foreign.length > 0) {
        throw new InstallError(
            fmt(
                _(
                    '{file} also writes {names}. Beside a second system the bench runs only updates that leave the bootloader, the modem and the data alone.',
                ),
                { file, names: foreign.join(', ') },
            ),
        );
    }
    if (!partitions.includes('super')) {
        throw new InstallError(fmt(_('{file} brings no whole Android'), { file }));
    }
    return partitions;
}

interface StartImages {
    readonly boot: string;
    readonly dtbo: string;
    readonly sha256: string;
}

/** Takes the two images out of the zip that the new recovery image is made of. */
async function startImages(context: SystemsContext, zip: string, directory: string): Promise<StartImages> {
    const paths = { boot: join(directory, 'new-boot.img'), dtbo: join(directory, 'new-dtbo.img') };
    for (const [name, path] of Object.entries(paths)) {
        if (!(await holdsOnce(zip, `${name}.img`))) {
            throw new InstallError(
                fmt(_('{file} brings no {name}'), { file: basename(zip), name: `${name}.img` }),
            );
        }
        requireSpace(context, LARGEST_IMAGE);
        writeFileSync(path, await memberOf(zip, `${name}.img`, LARGEST_IMAGE), { mode: 0o600 });
    }
    const hash = await hashInto(await hashInto(new Sha256(), paths.boot), paths.dtbo);
    return { ...paths, sha256: hash.hex() };
}

/** The image for the partition `recovery`, or why this Android cannot start there. */
function newRecovery({ boot, dtbo }: StartImages, directory: string, bytes: number): string {
    const { path, fits } = writeRecoveryImage({ boot, dtbo, to: join(directory, 'new-recovery.img'), bytes });
    if (fits) return path;
    throw new InstallError(_('the boot image and the dtbo of this zip do not belong together'));
}

/** See `SystemsBackend.planAndroidUpdate`. */
export async function planAndroidUpdate(
    context: SystemsContext,
    model: PhoneModel,
    phone: DetectedPhone,
    request: AndroidUpdateRequest,
): Promise<AndroidUpdatePlan> {
    const { port, facts, problem } = phone;
    const wanted = givenSha256(request.sha256);
    const file = requireFile(request.file);
    if (problem !== undefined) throw new InstallError(problem);
    requireUnlocked(facts);
    requireBattery(phone);
    const writes = await writesOf(file);
    let boot: AndroidUpdatePlan['boot'];
    if (request.boot !== undefined) {
        const path = requireFile(request.boot);
        withImage(path, (image) => requireLinuxBoot(image, packing));
        boot = { file: path, sha256: await sha256Of(path) };
    }
    const sha256 = await sha256Of(file);
    if (wanted !== undefined && wanted !== sha256) {
        throw new InstallError(
            fmt(_('the checksum of {file} is wrong; the file is not used'), { file: basename(file) }),
        );
    }
    const recovery = await recoveryFor(context, model.codename, request.recovery, file);
    // Opened and made here already: no question that ends in a refusal.
    const [recoverySha256, imagesSha256] = await withOpened(
        context,
        recovery,
        undefined,
        async (_image, directory, found) => {
            const images = await startImages(context, file, directory);
            newRecovery(images, directory, LARGEST_IMAGE);
            return [found, images.sha256] as const;
        },
    );
    return {
        model,
        port,
        file,
        sha256,
        checked: wanted !== undefined,
        writes,
        imagesSha256,
        ...(boot !== undefined && { boot }),
        recovery,
        recoverySha256,
        recoveryGiven: request.recovery !== undefined,
        backedUp: facts.backedUp === true || isBackedUp(context, facts.serial),
    };
}

/** A phone in its opened recovery, with root. */
class OpenPhone {
    constructor(
        private readonly context: SystemsContext,
        private readonly target: string,
        private readonly asRoot: AsRoot,
    ) {}

    private shell(command: string, timeoutMs = COMMAND_MS) {
        return this.context.adb.run(['-s', this.target, 'shell', this.asRoot(command)], {
            timeoutMs,
            ownSession: true,
        });
    }

    async partitions(): Promise<{ readonly boot: Found; readonly recovery: Found }> {
        const { stdout } = await this.shell(LIST);
        const found = parsePartitions(stdout, (name) => /^(?:boot|recovery)$/.test(name), LARGEST_IMAGE);
        const [boot, recovery] = ['boot', 'recovery'].map((name) =>
            found.find(({ partition }) => partition === name),
        );
        if (boot !== undefined && recovery !== undefined) return { boot, recovery };
        throw new InstallError(
            _(
                'this phone has no single boot and recovery partition, so the bench does not know this way for it',
            ),
        );
    }

    /** Copies a partition into a file, whole and unchanged. */
    async save(one: Found, file: string): Promise<string> {
        const { sha256, empty, changing } = await copyPartition(
            this.context,
            this.target,
            this.asRoot,
            one,
            file,
        );
        if (!empty && !changing) return sha256;
        throw new InstallError(fmt(_('there is no image in the partition {name}'), { name: one.partition }));
    }

    private async holds({ path }: Pick<Found, 'path'>, sha256: string): Promise<boolean> {
        return (await this.shell(`sha256sum ${path}`, WRITE_MS)).stdout.trim().split(/\s/)[0] === sha256;
    }

    private async writeOnce(one: Found, file: string, sha256: string): Promise<void> {
        const copy = `${DIRECTORY}/image`;
        await this.shell(`rm -rf ${DIRECTORY} && mkdir -m 700 ${DIRECTORY}`);
        try {
            const sent = await this.context.adb.run(['-s', this.target, 'push', file, copy], {
                timeoutMs: WRITE_MS,
                ownSession: true,
            });
            if (!sent.ok || !(await this.holds({ path: copy }, sha256))) {
                throw new InstallError(lastWords(sent) || _('the recovery refused the file'));
            }
            // Read again from the storage and not from the memory.
            await this.shell(
                `dd if=${copy} of=${one.path} bs=1048576 2>/dev/null && sync && echo 3 > /proc/sys/vm/drop_caches`,
                WRITE_MS,
            );
        } finally {
            await this.shell(`rm -rf ${DIRECTORY}`);
        }
        if (await this.holds(one, sha256)) return;
        throw new InstallError(_('the partition does not hold what was written'));
    }

    /** Writes an image and reads it back. Tries again: here a phone may be left without a system. */
    async write(one: Found, file: string, sha256: string): Promise<void> {
        for (let attempt = 1; ; attempt += 1) {
            try {
                if (!(await this.holds(one, sha256))) await this.writeOnce(one, file, sha256);
                return;
            } catch (error) {
                if (attempt === ATTEMPTS) {
                    throw new InstallError(
                        fmt(_('the partition {name} could not be written: {error}'), {
                            name: one.partition,
                            error: messageOf(error),
                        }),
                    );
                }
                await this.context.clock.sleep(RETRY_MS);
            }
        }
    }
}

/** Saves the Linux of the phone for good. The same image is kept once. */
async function keepBoot(
    context: SystemsContext,
    phone: OpenPhone,
    boot: Found,
    codename: string,
): Promise<{ readonly file: string; readonly sha256: string }> {
    const root = join(context.backupsRoot, SAVED);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (context.freeBytes(root) < boot.bytes + SPARE_BYTES) {
        throw new InstallError(_('there is not enough space on this computer for the backup'));
    }
    const partial = join(root, `${codename}.partial`);
    try {
        const sha256 = await phone.save(boot, partial);
        withImage(partial, (image) => requireLinuxBoot(image, packing));
        const file = join(root, `${codename}-boot-${sha256.slice(0, 16)}.img`);
        renameSync(partial, file);
        return { file, sha256 };
    } finally {
        rmSync(partial, { force: true });
    }
}

/** See `SystemsBackend.updateAndroid`. */
export async function updateAndroid(
    context: SystemsContext,
    plan: AndroidUpdatePlan,
    options: PackageOptions,
): Promise<AndroidUpdateResult> {
    requireAndroidUpdateConfirmation(plan, options.confirm);
    const { model, port, file, sha256, imagesSha256, recovery, recoverySha256 } = plan;
    const changed = (): InstallError =>
        new InstallError(_('a file changed since it was checked; run the command again'));
    let linux = plan.boot;
    let begun = false;
    let linuxIsBack = false;

    const work = async (opened: OpenedWork, asRoot: AsRoot): Promise<readonly string[]> => {
        const { directory } = opened;
        const phone = new OpenPhone(context, opened.phone.target, asRoot);
        const partitions = await phone.partitions();
        options.onEvent?.({ kind: 'save' });
        if (plan.boot === undefined) linux = await keepBoot(context, phone, partitions.boot, model.codename);
        else if ((await sha256Of(plan.boot.file)) !== plan.boot.sha256) throw changed();
        const keep = linux as NonNullable<typeof linux>;
        if (statSync(keep.file).size !== partitions.boot.bytes) {
            throw new InstallError(
                _('the boot image has another size than the boot partition of this phone'),
            );
        }

        const images = await startImages(context, file, directory);
        if (images.sha256 !== imagesSha256) throw changed();
        requireSpace(context, 2 * partitions.recovery.bytes);
        const old = join(directory, 'old-recovery.img');
        const oldSha256 = await phone.save(partitions.recovery, old);
        // After an update that broke off, the zip may have put its recovery there.
        if (plan.boot === undefined) {
            withImage(old, (now) => {
                requireSecondAndroid(now, packing);
                withImage(images.boot, (next) => requireNoOlder(next, now));
            });
        }
        const made = newRecovery(images, directory, partitions.recovery.bytes);
        const madeSha256 = await sha256Of(made);

        const failures: unknown[] = [];
        const attempt = async (step: () => Promise<void>): Promise<boolean> => {
            try {
                await step();
                return true;
            } catch (error) {
                failures.push(error);
                return false;
            }
        };
        let lines: readonly string[] = [];
        const updated = await attempt(async () => {
            lines = await runPackage(context, opened.phone, { path: file, sha256 }, () => {
                opened.begin();
                begun = true;
            });
        });
        if (!begun) throw failures[0];
        options.onEvent?.({ kind: 'write' });
        linuxIsBack = await attempt(() => phone.write(partitions.boot, keep.file, keep.sha256));
        // An update that failed leaves the layout as it was, so that it can run again.
        await attempt(() =>
            updated
                ? phone.write(partitions.recovery, made, madeSha256)
                : phone.write(partitions.recovery, old, oldSha256),
        );
        if (failures.length > 0) throw new InstallError(failures.map(messageOf).join('\n'));
        return lines;
    };
    try {
        const { result, clean } = await inOpenRecovery<readonly string[]>(
            context,
            {
                model,
                port,
                recovery,
                recoverySha256,
                stay: false,
                purpose: 'phone-bench system-update-android',
                reason: _('The Android of a phone is being updated'),
            },
            options,
            (opened, without) => withRoot(context, opened.phone, (asRoot) => work(opened, asRoot), without),
        );
        return { lines: result.map(clean), boot: (linux as NonNullable<typeof linux>).file };
    } catch (error) {
        if (!begun || linux === undefined || !existsSync(linux.file)) throw error;
        throw new InstallError(
            [
                messageOf(error),
                fmt(
                    linuxIsBack
                        ? _(
                              'The Linux is back in the boot partition and can start. Android may not be whole: run the command again, with --boot {path}, the saved start image of the Linux.',
                          )
                        : _(
                              'The phone stays in its recovery. Do not restart it before this worked; run the command again with --boot {path}, the saved start image of the Linux.',
                          ),
                    { path: linux.file },
                ),
            ].join('\n'),
        );
    }
}
