// Installs a package of the person on a phone, in a recovery the bench opens for it.

import { statSync } from 'node:fs';
import { basename } from 'node:path';

import {
    InstallError,
    UPDATER,
    UPDATER_SCRIPT,
    _,
    eraseLines,
    fmt,
    requirePackageConfirmation,
    requireUnlocked,
} from '@phone-bench/core';
import type { PackagePlan, PhoneModel } from '@phone-bench/core';

import { zipEntries, zipMember } from '../zip.js';
import type { DetectedPhone, PackageOptions, PackageRequest, PackageResult } from './api.js';
import { isBackedUp } from './backup.js';
import { sha256Of } from './files.js';
import { requireUpdater, runPackage } from './open-recovery.js';
import {
    capturedRecovery,
    givenSha256,
    inOpenRecovery,
    requireBattery,
    requireFile,
    withOpened,
} from './opened.js';
import type { SystemsContext } from './seams.js';
import { archiveReader } from './unpack.js';

/** A script has some kB; a program is larger and says nothing here. */
const LARGEST_SCRIPT = 1024 * 1024;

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

/** See `SystemsBackend.planPackage`. */
export async function planPackage(
    context: SystemsContext,
    model: PhoneModel,
    phone: DetectedPhone,
    request: PackageRequest,
): Promise<PackagePlan> {
    const { port, facts, problem } = phone;
    const wanted = givenSha256(request.sha256);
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
    // Opened here already: no question that ends in a refusal.
    const recoverySha256 = await withOpened(context, recovery, undefined, (_image, _directory, found) =>
        Promise.resolve(found),
    );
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

/** See `SystemsBackend.installPackage`. */
export async function installPackage(
    context: SystemsContext,
    plan: PackagePlan,
    options: PackageOptions,
): Promise<PackageResult> {
    requirePackageConfirmation(plan, options.confirm);
    const { model, port, file, sha256, recovery, recoverySha256, stay } = plan;
    const { result, clean } = await inOpenRecovery<readonly string[]>(
        context,
        {
            model,
            port,
            recovery,
            recoverySha256,
            stay,
            purpose: 'phone-bench system-zip',
            reason: _('A file is being installed on a phone'),
        },
        options,
        ({ phone, begin }, without) => runPackage(context, phone, { path: file, sha256 }, begin, without),
    );
    return { lines: result.map(clean) };
}
