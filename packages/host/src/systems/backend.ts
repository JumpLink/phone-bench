// The one implementation of `SystemsBackend` that touches real phones.

import { InstallError, _, findProvider, fmt, planInstall } from '@phone-bench/core';

import type { SystemsBackend } from './api.js';
import { captureRelease } from './archive.js';
import { backupPhone, isBackedUp } from './backup.js';
import { planTry, tryBoot } from './boot-try.js';
import { capturePhone, listCaptures } from './capture.js';
import { readComputer } from './computer.js';
import { installSystem } from './install.js';
import { keptLog } from './kept-log.js';
import { captureLinux } from './linux-capture.js';
import { listOffers } from './offers.js';
import { installPackage, planPackage } from './package-run.js';
import { listPhones } from './phones.js';
import { listRecords } from './records.js';
import { planSharedFolders, shareFolders, sharedFolders } from './shared-folders.js';
import {
    brokenPartition,
    changePartition,
    partitionWayBack,
    planPartitionChange,
} from './partition-change.js';
import { sharedPartition } from './shared-partition.js';
import { planAndroidUpdate, updateAndroid } from './update-android.js';
import { systemsContext } from './seams.js';
import type { SystemsSeams } from './seams.js';

/** The systems of the bench on this computer. A test replaces the seams. */
export function realSystems(seams: Partial<SystemsSeams> = {}): SystemsBackend {
    const context = systemsContext(seams);
    return {
        computer: () => readComputer(context.classRoot),
        phones: async () =>
            (await listPhones(context)).map((phone) =>
                isBackedUp(context, phone.facts.serial)
                    ? { ...phone, facts: { ...phone.facts, backedUp: true } }
                    : phone,
            ),
        offers: (model, refresh) => listOffers(context, model, refresh),
        plan: (model, release, facts) => {
            const provider = findProvider(context.providers, release.system);
            if (provider === undefined) {
                throw new InstallError(
                    fmt(_('the bench does not know the system {system}'), { system: release.system }),
                );
            }
            return planInstall(provider, model, release, facts);
        },
        install: (plan, options) => installSystem(context, plan, options),
        backup: (port, onPart) => backupPhone(context, port, onPart === undefined ? {} : { onPart }),
        capture: (port, onPart) => capturePhone(context, port, onPart === undefined ? {} : { onPart }),
        captureLinux: (request) => captureLinux(context, request),
        captureRelease: (release, onEvent) => captureRelease(context, release, onEvent),
        planTry: (model, phone, image) => planTry(context, model, phone, image),
        tryBoot: (plan, options) => tryBoot(context, plan, options),
        planPackage: (model, phone, request) => planPackage(context, model, phone, request),
        installPackage: (plan, options) => installPackage(context, plan, options),
        planAndroidUpdate: (model, phone, request) => planAndroidUpdate(context, model, phone, request),
        updateAndroid: (plan, options) => updateAndroid(context, plan, options),
        sharedFolders: (port) => sharedFolders(context, port),
        planSharedFolders: (model, phone, request) => planSharedFolders(context, model, phone, request),
        shareFolders: (plan, options) => shareFolders(context, plan, options),
        planPartitionChange: (model, phone, request) => planPartitionChange(context, model, phone, request),
        brokenPartition: (codename, port) => brokenPartition(context, codename, port),
        partitionWayBack: (codename, port) => partitionWayBack(context, codename, port),
        changePartition: (plan, options) => changePartition(context, plan, options),
        sharedPartition: (port, bytes) => sharedPartition(context, port, bytes),
        keptLog: (port) => keptLog(context, port),
        captures: () => listCaptures(context),
        records: () => listRecords(context),
    };
}
