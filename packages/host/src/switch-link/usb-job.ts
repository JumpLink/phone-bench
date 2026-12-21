// Sphaira's USB install and export as a background job.
//
// WHY A JOB. The console starts the exchange only when someone opens the menu,
// and a game takes minutes.

import { statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import { SphairaError, TitleLibrary, _, fmt, serveExport, serveInstall } from '@phone-bench/core';
import type { SphairaLink, SphairaProgress } from '@phone-bench/core';

import { jobStatus, startJob } from '../jobs.js';
import type { JobSpec, JobStatus, SpawnWorker } from '../jobs.js';
import { withLease } from '../lease.js';
import { cacheDir } from '../private-files.js';
import { exportInto, installables, isFolder, offeredFile, scanLibrary } from './sphaira-files.js';
import { openSphaira, switchLeaseId, waitForSphaira } from './switch-usb.js';

/** `spec.worker` of these jobs. */
export const USB_JOB_WORKER = 'sphaira-usb';
/** How long the export screen gets to send its first header. */
const SYNC_SECONDS = 60;

export const usbJobsRoot = (): string => join(cacheDir(), 'usb-jobs');

export const usbJobStatus = (job?: string) => jobStatus(usbJobsRoot(), job);

export interface UsbJobArguments {
    /** install: absolute files or folders. */
    readonly paths?: readonly string[];
    /** export: the folder the files go to. */
    readonly folder?: string;
    /** export: folders whose titles the console skips. */
    readonly library?: readonly string[];
}

export interface UsbJobOptions {
    readonly waitSeconds?: number;
    readonly dryRun?: boolean;
    readonly root?: string;
    readonly spawn?: SpawnWorker;
}

function requireFolder(name: string, path: string): string {
    if (!isAbsolute(path) || !isFolder(path)) {
        throw new SphairaError(
            fmt(_('{name} must be an existing absolute directory: {path}'), { name, path }),
        );
    }
    return path;
}

/** Checks the request and starts its job; `dryRun` only answers what the job would do. */
export function startUsbJob(
    kind: 'install' | 'export',
    args: UsbJobArguments,
    options: UsbJobOptions = {},
): Record<string, unknown> {
    const { waitSeconds = 600, dryRun = false, root = usbJobsRoot(), spawn } = options;
    let work: Record<string, unknown>;
    if (kind === 'install') {
        const files = installables(args.paths ?? []);
        const bytes = files.reduce((sum, path) => sum + Number(statSync(path).size), 0);
        work = { files, bytes };
    } else {
        work = {
            folder: requireFolder('folder', args.folder ?? ''),
            library: (args.library ?? []).map((path) => requireFolder('library', path)),
        };
    }
    const spec = { kind, ...work, wait_seconds: waitSeconds };
    if (dryRun) return { ...spec, dry_run: true };
    return startJob(root, kind, { worker: USB_JOB_WORKER, ...spec }, spawn);
}

const mib = (bytes: number): number => Math.floor(bytes / 2 ** 20);

/** Reports a file every two seconds, and its end. */
function progressLines(say: (line: string) => void, clock: () => number = Date.now): SphairaProgress {
    let last = 0;
    return (name, done, total) => {
        if (clock() - last < 2000 && done < total) return;
        last = clock();
        say(`${name}: ${mib(done)} of ${mib(total)} MiB`);
    };
}

async function serve(spec: JobSpec, link: SphairaLink, say: (line: string) => void): Promise<JobStatus> {
    const progress = progressLines(say);
    if (spec.kind === 'install') {
        const files = (spec.files as string[]).map(offeredFile);
        return { state: 'done', ...(await serveInstall(link, files, progress)) };
    }
    const folder = spec.folder as string;
    const folders = spec.library as string[];
    let library: TitleLibrary | undefined;
    if (folders.length > 0) {
        library = new TitleLibrary();
        for (const path of [...folders, folder]) scanLibrary(library, path);
    }
    const report = await serveExport(link, exportInto(folder), library, progress);
    if (report.incomplete.length === 0 && report.refused.length === 0) return { state: 'done', ...report };
    return { state: 'failed', ...report, error: _('some exports were incomplete or refused') };
}

/** The worker: waits for the console and serves it. `say` writes the job's log. */
export async function runUsbJob(
    spec: JobSpec,
    say: (line: string) => void,
    given?: SphairaLink,
): Promise<JobStatus> {
    if (given !== undefined) return serve(spec, given, say).finally(() => given.close());
    const found = await waitForSphaira(Number(spec.wait_seconds));
    return withLease(switchLeaseId(found.device), `phone-bench usb-${String(spec.kind)}`, async () => {
        say('console found, exchange starts');
        const link = await openSphaira(found);
        try {
            // Only the export screen was seen to lose its first header; on the install
            // screen an error result could cancel the install, so it is left alone.
            if (spec.kind === 'export') await link.sync(SYNC_SECONDS);
            return await serve(spec, link, say);
        } finally {
            await link.close();
        }
    });
}
