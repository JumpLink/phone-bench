// An install as a background job, for the MCP server.
//
// THE SPEC NAMES THE PLAN, it does not hold it. The worker reads the phone and
// the indexes again and makes the plan anew. Its id is part of the confirmation,
// so a release that changed in between is refused.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
    InstallError,
    UsageError,
    _,
    fmt,
    requireConfirmation,
    requireAndroidUpdateConfirmation,
    requirePackageConfirmation,
    requireSharedFoldersConfirmation,
    requirePartitionConfirmation,
} from '@phone-bench/core';
import type {
    AndroidUpdatePlan,
    PackagePlan,
    PartitionChangePlan,
    SharedFoldersPlan,
} from '@phone-bench/core';

import { jobStatus, startJob } from '../jobs.js';
import type { JobRecord, JobSpec, JobStatus, SpawnWorker } from '../jobs.js';
import { cacheDir, removeFile } from '../private-files.js';
import {
    choosePlan,
    eventLines,
    planRecord,
    runPlan,
    systemChangePartition,
    systemPartitionPlan,
    systemShareFolders,
    systemUpdateAndroid,
    systemUpdateAndroidPlan,
    systemSharedFoldersPlan,
    systemZip,
    systemZipPlan,
} from './actions.js';
import type { PlanRequest } from './actions.js';
import type {
    AndroidUpdateRequest,
    PackageRequest,
    PartitionChangeRequest,
    SharedFoldersRequest,
    SystemsBackend,
} from './api.js';
import type { Clock } from './seams.js';
import { realClock } from './seams.js';

export const SYSTEM_WORKER = 'system';
export const ZIP_WORKER = 'system-zip';
export const UPDATE_ANDROID_WORKER = 'system-update-android';
export const SHARED_FOLDERS_WORKER = 'system-shared-folders';
export const SHARED_PARTITION_WORKER = 'system-shared-partition';

/** One install at a time: a person can follow only one phone. */
export const systemJobsRoot = (): string => join(cacheDir(), 'system-jobs');

/** The step the job waits at, and the answer to it. */
const WAITING = 'person-waiting';
const DONE = 'person-done';

export interface SystemInstallRequest extends PlanRequest {
    readonly confirm?: string;
    readonly dry_run?: boolean;
}

/** Starts the job, or answers the plan of a dry run. */
export async function startSystemInstall(
    backend: SystemsBackend,
    request: SystemInstallRequest,
    root: string = systemJobsRoot(),
    spawn?: SpawnWorker,
): Promise<object> {
    const chosen = await choosePlan(backend, request);
    const record = planRecord(chosen);
    if (request.dry_run === true) return record;
    // Refused before the job starts, so the caller hears it at once.
    requireConfirmation(chosen.plan, chosen.port, request.confirm);
    const { system, codename, version, channel, variant, port, plan_id, confirm } = record;
    const spec = {
        worker: SYSTEM_WORKER,
        system,
        codename,
        version,
        channel,
        variant,
        port,
        plan_id,
        confirm,
    };
    return startJob(root, `system-${system}`, spec, spawn);
}

/** Starts the install of a package as a job. */
export function startSystemZip(
    plan: PackagePlan,
    confirm: string,
    root: string = systemJobsRoot(),
    spawn?: SpawnWorker,
): JobRecord {
    // Refused before the job starts, so the caller hears it at once.
    requirePackageConfirmation(plan, confirm);
    const { port, file, recovery, sha256, checked, stay } = plan;
    const spec = { worker: ZIP_WORKER, port, file, recovery, stay, confirm, ...(checked && { sha256 }) };
    return startJob(root, 'system-zip', spec, spawn);
}

/** The work of that job. It checks both files again: the confirmation names what is in them. */
export async function zipWorker(
    spec: JobSpec,
    backend: SystemsBackend,
    say: (line: string) => void,
): Promise<JobStatus> {
    const { confirm, ...request } = spec as unknown as PackageRequest & {
        readonly port: string;
        readonly confirm: string;
    };
    const plan = await systemZipPlan(backend, request);
    return { state: 'done', record: await systemZip(backend, plan, { confirm }, say) };
}

/** Starts the change of the shared folders as a job. */
export function startSharedFolders(
    plan: SharedFoldersPlan,
    confirm: string,
    root: string = systemJobsRoot(),
    spawn?: SpawnWorker,
): JobRecord {
    // Refused before the job starts, so the caller hears it at once.
    requireSharedFoldersConfirmation(plan, confirm);
    const { port, folders, rom, recovery } = plan;
    const spec = {
        worker: SHARED_FOLDERS_WORKER,
        port,
        folders,
        recovery,
        confirm,
        ...(rom !== undefined && { rom: rom.file, ...(rom.checked && { sha256: rom.sha256 }) }),
    };
    return startJob(root, 'system-shared-folders', spec, spawn);
}

/** The work of that job. Like `zipWorker` it checks the files again. */
export async function sharedFoldersWorker(
    spec: JobSpec,
    backend: SystemsBackend,
    say: (line: string) => void,
): Promise<JobStatus> {
    const { confirm, ...request } = spec as unknown as SharedFoldersRequest & {
        readonly port: string;
        readonly confirm: string;
    };
    const plan = await systemSharedFoldersPlan(backend, request);
    return { state: 'done', record: await systemShareFolders(backend, plan, { confirm }, say) };
}

/** Starts the change of the partition for those folders as a job. */
export function startPartitionChange(
    plan: PartitionChangePlan,
    confirm: string,
    root: string = systemJobsRoot(),
    spawn?: SpawnWorker,
): JobRecord {
    // Refused before the job starts, so the caller hears it at once.
    requirePartitionConfirmation(plan, confirm);
    const { port, change, wanted: bytes, guid, recovery } = plan;
    const spec = {
        worker: SHARED_PARTITION_WORKER,
        port,
        guid,
        recovery,
        confirm,
        ...(change === 'make' && { bytes }),
    };
    return startJob(root, 'system-shared-partition', spec, spawn);
}

/** The work of that job. It reads the phone again: another table there makes another confirmation. */
export async function sharedPartitionWorker(
    spec: JobSpec,
    backend: SystemsBackend,
    say: (line: string) => void,
): Promise<JobStatus> {
    const { confirm, ...request } = spec as unknown as PartitionChangeRequest & {
        readonly port: string;
        readonly confirm: string;
    };
    const plan = await systemPartitionPlan(backend, request);
    return { state: 'done', record: await systemChangePartition(backend, plan, { confirm }, say) };
}

/** Starts the update of the second Android as a job. */
export function startUpdateAndroid(
    plan: AndroidUpdatePlan,
    confirm: string,
    root: string = systemJobsRoot(),
    spawn?: SpawnWorker,
): JobRecord {
    // Refused before the job starts, so the caller hears it at once.
    requireAndroidUpdateConfirmation(plan, confirm);
    const { port, file, sha256, checked, boot, recovery } = plan;
    const spec = {
        worker: UPDATE_ANDROID_WORKER,
        port,
        file,
        recovery,
        confirm,
        ...(checked && { sha256 }),
        ...(boot !== undefined && { boot: boot.file }),
    };
    return startJob(root, 'system-update-android', spec, spawn);
}

/** The work of that job. Like `zipWorker` it checks the files again. */
export async function updateAndroidWorker(
    spec: JobSpec,
    backend: SystemsBackend,
    say: (line: string) => void,
): Promise<JobStatus> {
    const { confirm, ...request } = spec as unknown as AndroidUpdateRequest & {
        readonly port: string;
        readonly confirm: string;
    };
    const plan = await systemUpdateAndroidPlan(backend, request);
    return { state: 'done', record: await systemUpdateAndroid(backend, plan, { confirm }, say) };
}

const readNumber = (path: string): number | undefined =>
    existsSync(path) ? Number(readFileSync(path, 'utf8')) : undefined;

interface Answer {
    readonly step: number;
    /** The step did not work, or the phone is not as the step says. */
    readonly stop: boolean;
}

const readAnswer = (path: string): Answer | undefined =>
    existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Answer) : undefined;

/** The work of the job. `say` writes its log. */
export async function systemWorker(
    spec: JobSpec,
    directory: string,
    backend: SystemsBackend,
    say: (line: string) => void,
    clock: Clock = realClock,
): Promise<JobStatus> {
    const request = spec as unknown as SystemInstallRequest;
    const chosen = await choosePlan(backend, request);
    const waiting = join(directory, WAITING);
    const done = join(directory, DONE);
    const record = await runPlan(backend, chosen, {
        confirm: request.confirm,
        onEvent: eventLines(chosen.plan.steps.length, say),
        personDone: async (index) => {
            writeFileSync(waiting, String(index + 1));
            let answer: Answer | undefined;
            while (answer?.step !== index + 1) {
                await clock.sleep(1000);
                answer = readAnswer(done);
            }
            removeFile(waiting);
            if (answer.stop) throw new InstallError(_('the person at the phone ended the install here'));
        },
    });
    return { state: record.result, record };
}

/** Tells a running job that the person did the step it waits at, or that it has to end there. */
export function continueSystemJob(
    job: string,
    step: number,
    root: string = systemJobsRoot(),
    stop = false,
): object {
    if (job === '') throw new UsageError(_('name the job'));
    const record = jobStatus(root, job) as JobRecord;
    if (record.state !== 'running') {
        throw new InstallError(fmt(_('the job {job} does not run'), { job }));
    }
    const directory = join(root, job);
    if (readNumber(join(directory, WAITING)) !== step) {
        throw new UsageError(fmt(_('the job does not wait at step {step}'), { step }));
    }
    // Renamed, so that the job never reads half of it.
    const answer = join(directory, DONE);
    writeFileSync(`${answer}.new`, JSON.stringify({ step, stop } satisfies Answer));
    renameSync(`${answer}.new`, answer);
    return { job, step, continued: !stop };
}
