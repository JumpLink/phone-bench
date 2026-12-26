// The hidden command a background job runs as; see host's jobs.ts.

import { BenchError, _, fmt } from '@phone-bench/core';
import {
    LINUX_WORKER,
    SHARED_FOLDERS_WORKER,
    SHARED_PARTITION_WORKER,
    SYSTEM_WORKER,
    UPDATE_ANDROID_WORKER,
    USB_JOB_WORKER,
    ZIP_WORKER,
    finishJob,
    linuxWorker,
    realSystems,
    runUsbJob,
    sharedFoldersWorker,
    sharedPartitionWorker,
    systemWorker,
    updateAndroidWorker,
    zipWorker,
} from '@phone-bench/host';
import type { JobSpec, JobStatus } from '@phone-bench/host';

import { command } from '../command.js';
import { EXIT } from '../exit.js';

/** The code that runs a job, by `spec.worker`. */
export const WORKERS: Record<string, (spec: JobSpec, directory: string) => Promise<JobStatus>> = {
    // The worker's stdout is the job's log.
    [USB_JOB_WORKER]: (spec) => runUsbJob(spec, (line) => console.log(line)),
    [LINUX_WORKER]: (spec) => linuxWorker(spec, { say: (text) => console.log(text) }),
    [SYSTEM_WORKER]: (spec, directory) =>
        systemWorker(spec, directory, realSystems(), (line) => console.log(line)),
    [SHARED_FOLDERS_WORKER]: (spec) => sharedFoldersWorker(spec, realSystems(), (line) => console.log(line)),
    [SHARED_PARTITION_WORKER]: (spec) =>
        sharedPartitionWorker(spec, realSystems(), (line) => console.log(line)),
    [UPDATE_ANDROID_WORKER]: (spec) => updateAndroidWorker(spec, realSystems(), (line) => console.log(line)),
    [ZIP_WORKER]: (spec) => zipWorker(spec, realSystems(), (line) => console.log(line)),
};

export const jobCommands = [
    command({
        name: 'job <directory>',
        describe: false,
        positionals: { directory: { type: 'string', demandOption: true } },
        run: async ({ directory }) => {
            const status = await finishJob(directory, (spec) => {
                const worker = WORKERS[spec.worker];
                if (worker === undefined) {
                    throw new BenchError(fmt(_('unknown background job: {worker}'), { worker: spec.worker }));
                }
                return worker(spec, directory);
            });
            return status.state === 'done' ? EXIT.ok : EXIT.readOnly;
        },
    }),
];
