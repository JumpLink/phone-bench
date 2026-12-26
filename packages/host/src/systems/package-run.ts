// Installs a package of the person on a phone, in a recovery the bench opens for it.

import { copyFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import {
    InstallError,
    UPDATER,
    UPDATER_SCRIPT,
    UsageError,
    _,
    cleanText,
    eraseLines,
    fmt,
    matchAgain,
    rememberPhone,
    requireModel,
    requirePackageConfirmation,
    requireUnlocked,
} from '@phone-bench/core';
import type { PackagePlan, PhoneModel } from '@phone-bench/core';

import { zipEntries, zipMember } from '../zip.js';
import type { DetectedPhone, PackageOptions, PackageRequest, PackageResult } from './api.js';
import { isBackedUp } from './backup.js';
import { storedImage } from './boot-check.js';
import { captureOf } from './boot-try.js';
import { keepAwake } from './computer.js';
import { sha256Of } from './files.js';
import { makeOpenRecovery, requireUpdater, runPackage, startOpenRecovery } from './open-recovery.js';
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

/** A script has some kB; a program is larger and says nothing here. */
const LARGEST_SCRIPT = 1024 * 1024;

const requireFile = (path: string): string => {
    const file = resolve(path);
    if (existsSync(file) && statSync(file).isFile()) return file;
    throw new UsageError(fmt(_('there is no file {path}'), { path }));
};

const requireBattery = ({ facts }: Pick<DetectedPhone, 'facts'>): void => {
    if (facts.batteryOk === false) {
        throw new InstallError(_('the battery is too low; charge the phone first'));
    }
};

/** What the scripts of a package say about erasing. */
async function erasesOf(file: string): Promise<string[]> {
    const read = archiveReader(file);
    const { size: total } = statSync(file);
    const texts: string[] = [];
    for (const { name, size } of await zipEntries(read, total)) {
        if ((name !== UPDATER && name !== UPDATER_SCRIPT) || size > LARGEST_SCRIPT) continue;
        const text = new TextDecoder().decode(await zipMember(read, total, name, LARGEST_SCRIPT));
        if (name === UPDATER_SCRIPT || text.startsWith('#!')) texts.push(text);
    }
    return eraseLines(texts.join('\n'));
}

/** The recovery in the newest capture of this phone. */
function capturedRecovery(context: SystemsContext, codename: string): string {
    const path = storedImage(captureOf(context, codename), 'recovery');
    if (path !== undefined) return path;
    throw new InstallError(
        _('the capture of this phone has no recovery; give the recovery image of the installed system'),
    );
}

/** Makes the opened recovery of a file, for as long as `work` runs. */
async function withOpened<T>(
    context: SystemsContext,
    recovery: string,
    sha256: string | undefined,
    work: (image: string) => Promise<T>,
): Promise<T> {
    const directory = workDirectory(context);
    try {
        // A copy: the file can change while the question is open.
        const copy = join(directory, 'recovery.img');
        if (existsSync(recovery)) copyFileSync(recovery, copy);
        if (sha256 !== undefined && (!existsSync(copy) || (await sha256Of(copy)) !== sha256)) {
            throw new InstallError(_('the image changed since it was checked; run the command again'));
        }
        return await work(makeOpenRecovery(context, copy, directory).path);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

/** See `SystemsBackend.planPackage`. */
export async function planPackage(
    context: SystemsContext,
    model: PhoneModel,
    phone: DetectedPhone,
    request: PackageRequest,
): Promise<PackagePlan> {
    const { port, facts, problem } = phone;
    const wanted = request.sha256?.trim().toLowerCase();
    if (wanted !== undefined && !/^[0-9a-f]{64}$/.test(wanted)) {
        throw new UsageError(_('a SHA-256 has 64 characters from 0 to 9 and a to f'));
    }
    const file = requireFile(request.file);
    if (problem !== undefined) throw new InstallError(problem);
    requireUnlocked(facts);
    requireBattery(phone);
    await requireUpdater(file, basename(file));
    const recovery =
        request.recovery === undefined
            ? capturedRecovery(context, model.codename)
            : requireFile(request.recovery);
    const sha256 = await sha256Of(file);
    if (wanted !== undefined && wanted !== sha256) {
        throw new InstallError(
            fmt(_('the checksum of {file} is wrong; the file is not used'), { file: basename(file) }),
        );
    }
    const recoverySha256 = await sha256Of(recovery);
    // No question that ends in a refusal.
    await withOpened(context, recovery, recoverySha256, () => Promise.resolve());
    return {
        model,
        port,
        file,
        sha256,
        checked: wanted !== undefined,
        recovery,
        recoverySha256,
        erases: await erasesOf(file),
        backedUp: facts.backedUp === true || isBackedUp(context, facts.serial),
        stay: request.stay === true,
    };
}

async function run(
    context: SystemsContext,
    plan: PackagePlan,
    image: string,
    { onEvent, cancelled }: PackageOptions,
    secrets: Set<string>,
): Promise<PackageResult> {
    const ports = socketPorts(context, plan.port);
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
    const first = await plannedPhone(followed, plan.model);
    requireBattery(first);
    const install = (phone: SeenPhone, without?: () => Promise<readonly string[]>) =>
        runPackage(
            context,
            phone,
            { path: plan.file, sha256: plan.sha256 },
            () => {
                followed.checkCancelled?.();
                running = true;
                onEvent?.({ kind: 'run' });
            },
            without,
        );
    const openAndInstall = async (): Promise<readonly string[]> => {
        const phone = await plannedBootloader(followed, plan.model, first, ports, () =>
            onEvent?.({ kind: 'bootloader' }),
        );
        requireBattery(phone);
        followed.checkCancelled?.();
        onEvent?.({ kind: 'open' });
        const recovery = await startOpenRecovery(followed, phone, image);
        const known = rememberPhone(first.match, first.facts, [...ports]);
        requireModel(plan.model, matchAgain(known, recovery, context.models));
        requireSameSerial(phone, recovery);
        return install(recovery);
    };
    // A recovery that is open already, from the file before, still has in memory what that file left there.
    const lines =
        first.facts.link === 'recovery' ? await install(first, openAndInstall) : await openAndInstall();
    if (!plan.stay) {
        onEvent?.({ kind: 'restart' });
        await sendRestart(followed);
    }
    return { lines: lines.map((line) => cleanText(line, [...secrets])) };
}

/** See `SystemsBackend.installPackage`. */
export async function installPackage(
    context: SystemsContext,
    plan: PackagePlan,
    options: PackageOptions,
): Promise<PackageResult> {
    requirePackageConfirmation(plan, options.confirm);
    requireFree(context, plan.port);
    const secrets = new Set<string>();
    try {
        return await withOpened(context, plan.recovery, plan.recoverySha256, (image) =>
            keepAwake(context, _('A file is being installed on a phone'), () =>
                withModel(
                    context,
                    { codename: plan.model.codename, port: plan.port },
                    'phone-bench system-zip',
                    () => run(context, plan, image, options, secrets),
                ),
            ),
        );
    } catch (error) {
        if (!(error instanceof InstallError)) throw error;
        throw new InstallError(cleanText(messageOf(error), [...secrets, context.cacheRoot]));
    }
}
