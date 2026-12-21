// Background jobs: work that takes longer than one MCP call may run.
//
// A job is a directory with `spec.json` (what to do), `log` (the worker's
// output) and, once it ended, `status.json`. The worker is this same
// program, started detached as `phone-bench job <directory>`; it outlives
// the CLI call or the MCP server that started it. The layout is the Python
// prototype's, so old jobs stay readable.
//
// `spec.worker` names the function that does the work; the CLI maps it.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { _, BenchError, fmt } from '@phone-bench/core';

import { cacheDir } from './private-files.js';

/** What a job has to do. `worker` picks the code that runs it. */
export interface JobSpec {
    readonly worker: string;
    readonly pid?: number;
    readonly [key: string]: unknown;
}

/** How a job ended. */
export interface JobStatus {
    readonly state: 'done' | 'failed';
    readonly error?: string;
    readonly [key: string]: unknown;
}

/** A job as it is reported. */
export interface JobRecord {
    readonly job: string;
    readonly state: string;
    readonly progress?: string | null;
    readonly [key: string]: unknown;
}

/** The jobs that touch a card, a root partition or a Linux phone; only one of them runs at a time. */
export const sdJobsRoot = (): string => join(cacheDir(), 'sd-jobs');

/** Whether a process runs. A zombie does not: it still answers kill(0) until its parent reaps it. */
export function pidAlive(pid: unknown): boolean {
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
    let stat: string;
    try {
        stat = readFileSync(`/proc/${pid}/stat`, 'latin1');
    } catch {
        return false;
    }
    return !stat
        .slice(stat.lastIndexOf(')') + 1)
        .trimStart()
        .startsWith('Z');
}

function readJson(path: string): Record<string, unknown> {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

/** The record of one job directory. */
export function readJob(directory: string): JobRecord {
    const { worker: _worker, ...spec } = readJson(join(directory, 'spec.json'));
    const job = basename(directory);
    if (existsSync(join(directory, 'status.json'))) {
        return { job, ...spec, ...readJson(join(directory, 'status.json')) } as JobRecord;
    }
    const record: Record<string, unknown> = { job, ...spec, state: pidAlive(spec.pid) ? 'running' : 'died' };
    if (existsSync(join(directory, 'log'))) {
        const tail = new TextDecoder().decode(readFileSync(join(directory, 'log')).slice(-400));
        const lines = tail
            .split(/[\r\n]+/)
            .map((line) => line.trim())
            .filter(Boolean);
        record.progress = lines[lines.length - 1] ?? null;
    }
    return record as unknown as JobRecord;
}

function jobNames(root: string): string[] {
    if (!existsSync(root)) return [];
    return readdirSync(root)
        .filter((name) => existsSync(join(root, name, 'spec.json')))
        .sort();
}

/** The jobs under `root` that still run. */
export function runningJobs(root: string): JobRecord[] {
    return jobNames(root)
        .map((name) => readJob(join(root, name)))
        .filter((job) => job.state === 'running');
}

/** One job by its id, or the last five. */
export function jobStatus(root: string, job?: string): JobRecord | { jobs: JobRecord[] } {
    const names = jobNames(root);
    if (job !== undefined && job !== '') {
        if (!names.includes(job)) throw new BenchError(fmt(_('no such job: {job}'), { job }));
        return readJob(join(root, job));
    }
    return { jobs: names.slice(-5).map((name) => readJob(join(root, name))) };
}

/** Starts the worker process of a job directory and returns its pid. */
export type SpawnWorker = (directory: string) => number;

/** This program again, in its own session, writing into the job's log. */
function spawnSelf(directory: string): number {
    const bundle = imports.system.programPath;
    if (!bundle) throw new BenchError(_('cannot start a background job: the program path is unknown'));
    const launcher = new Gio.SubprocessLauncher({ flags: Gio.SubprocessFlags.STDERR_MERGE });
    launcher.set_stdout_file_path(join(directory, 'log'));
    const child = launcher.spawnv(['setsid', 'gjs', '-m', bundle, 'job', directory]);
    return Number(child.get_identifier());
}

/**
 * Creates the job directory and starts the worker.
 *
 * Refuses while another job runs under the same root. `label` ends the job's
 * id, e.g. `restore` in `20261221-183000-restore`.
 */
export function startJob(
    root: string,
    label: string,
    spec: JobSpec,
    spawn: SpawnWorker = spawnSelf,
): JobRecord & { dry_run: false } {
    if (runningJobs(root).length > 0) throw new BenchError(_('a background job is still running'));
    const stamp = GLib.DateTime.new_now_local().format('%Y%m%d-%H%M%S') ?? '';
    const job = `${stamp}-${label}`;
    const directory = join(root, job);
    mkdirSync(root, { recursive: true });
    mkdirSync(directory);
    writeFileSync(join(directory, 'spec.json'), JSON.stringify(spec));
    const pid = spawn(directory);
    writeFileSync(join(directory, 'spec.json'), JSON.stringify({ ...spec, pid }));
    const { worker: _worker, ...shown } = spec;
    return { job, ...shown, pid, state: 'running', dry_run: false };
}

/** The worker's side: runs `work` on the spec and always leaves a `status.json`. */
export async function finishJob(
    directory: string,
    work: (spec: JobSpec) => Promise<JobStatus>,
): Promise<JobStatus> {
    const spec = readJson(join(directory, 'spec.json')) as unknown as JobSpec;
    let status: JobStatus;
    try {
        status = await work(spec);
    } catch (error) {
        status = { state: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
    writeFileSync(join(directory, 'status.json'), JSON.stringify(status));
    return status;
}
