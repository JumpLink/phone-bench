// The parts every device shares: the lease, the background jobs, the bus.

import { describe, expect, it } from '@gjsify/unit';
import GLib from 'gi://GLib';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import { LeaseBusy } from '@phone-bench/core';

import { finishJob, jobStatus as anyJobStatus, pidAlive, runningJobs, startJob } from './jobs.js';
import type { JobRecord } from './jobs.js';
import { deviceLease, leaseHolder } from './lease.js';
import { holdProgram, runProgram, runProgramAsync } from './program.js';
import { listUsb } from './sysfs-usb.js';

/** Runs `fn` in a fresh directory that is also $XDG_RUNTIME_DIR. */
async function inDirectory(fn: (directory: string) => Promise<void> | void): Promise<void> {
    const directory = mkdtempSync(join(tmpdir(), 'phone-bench-foundation-'));
    const previous = GLib.getenv('XDG_RUNTIME_DIR');
    GLib.setenv('XDG_RUNTIME_DIR', directory, true);
    try {
        await fn(directory);
    } finally {
        if (previous === null) GLib.unsetenv('XDG_RUNTIME_DIR');
        else GLib.setenv('XDG_RUNTIME_DIR', previous, true);
        rmSync(directory, { recursive: true, force: true });
    }
}

const jobStatus = (root: string, job: string) => anyJobStatus(root, job) as JobRecord;
const flock = (path: string) => runProgram(['flock', '--nonblock', path, 'true']).ok;

export default async () => {
    await describe('the device lease', async () => {
        await it('is an flock that scripts/phone-lease sees, with its one-line format', async () => {
            await inDirectory((directory) => {
                const path = join(directory, 'phone-bench', 'apollo.lock');
                expect(leaseHolder('apollo')).toBe(null);
                const lease = deviceLease('apollo', 'a  test\nrun');
                expect(flock(path)).toBe(false);
                expect(
                    /^session=\S+ since=\d\d:\d\d:\d\d purpose=a test run\n$/.test(
                        readFileSync(path, 'utf8'),
                    ),
                ).toBe(true);
                expect(statSync(path).mode & 0o777).toBe(0o600);
                expect(leaseHolder('apollo')?.includes('purpose=a test run')).toBe(true);
                lease.release();
                expect(flock(path)).toBe(true);
                expect(leaseHolder('apollo')).toBe(null);
            });
        });

        await it('is not lost with Ctrl+C, and others may look at it meanwhile', async () => {
            await inDirectory(async (directory) => {
                const path = join(directory, 'phone-bench', 'apollo.lock');
                deviceLease('apollo', 'makes the file').release();
                // Somebody else who only asks holds a shared lock for a moment.
                const looking = runProgramAsync(['flock', '--shared', path, 'sleep', '0.3']);
                await new Promise((resolve) => setTimeout(resolve, 100));
                expect(leaseHolder('apollo')).toBe(null);
                const lease = deviceLease('apollo', 'a test run');
                await looking;
                // Ctrl+C reaches the group of this process; the helper leads another one.
                const groups = runProgram(['ps', '-o', 'pgid=', '--ppid', String(process.pid)]);
                const own = runProgram(['ps', '-o', 'pgid=', '-p', String(process.pid)]).stdout.trim();
                expect(groups.stdout.split('\n').some((one) => one.trim() !== '' && one.trim() !== own)).toBe(
                    true,
                );
                lease.release();
            });
        });

        await it('refuses a second run and names the holder', async () => {
            await inDirectory(() => {
                const lease = deviceLease('m7', 'the first');
                try {
                    let error: unknown;
                    try {
                        deviceLease('m7', 'the second');
                    } catch (caught) {
                        error = caught;
                    }
                    expect(error instanceof LeaseBusy).toBe(true);
                    expect((error as Error).message.includes('the first')).toBe(true);
                } finally {
                    lease.release();
                }
            });
        });

        await it('refuses a bad id and a lock file that is a link', async () => {
            await inDirectory((directory) => {
                expect(() => deviceLease('../x', 'y')).toThrow(/invalid device identity/);
                mkdirSync(join(directory, 'phone-bench'));
                writeFileSync(join(directory, 'target'), 'precious');
                symlinkSync(join(directory, 'target'), join(directory, 'phone-bench', 'm7.lock'));
                expect(() => deviceLease('m7', 'y')).toThrow();
                expect(readFileSync(join(directory, 'target'), 'utf8')).toBe('precious');
            });
        });
    });

    await describe('the background jobs', async () => {
        const spec = { worker: 'copy', source: '/a' };

        await it('run one at a time and report their progress and end', async () => {
            await inDirectory(async (root) => {
                const alive = Number(GLib.file_read_link('/proc/self'));
                const started = startJob(root, 'restore', spec, () => alive);
                expect(started.job.endsWith('-restore')).toBe(true);
                expect('worker' in started).toBe(false);
                writeFileSync(join(root, started.job, 'log'), '10%\r20%\r');
                expect(runningJobs(root).map((job) => job.progress)).toStrictEqual(['20%']);
                expect(() => startJob(root, 'other', spec, () => alive)).toThrow();
                await finishJob(join(root, started.job), async () => ({ state: 'done', files: 3 }));
                const done = jobStatus(root, started.job);
                expect([done.state, done.files, done.source]).toStrictEqual(['done', 3, '/a']);
            });
        });

        await it('end as failed when the worker throws, and as died when it vanished', async () => {
            await inDirectory(async (root) => {
                const first = startJob(root, 'a', spec, () => 0);
                expect(jobStatus(root, first.job).state).toBe('died');
                await finishJob(join(root, first.job), async () => {
                    throw new Error('no card');
                });
                expect(jobStatus(root, first.job).error).toBe('no card');
                expect(() => jobStatus(root, '../x')).toThrow();
                expect(pidAlive(-1)).toBe(false);
            });
        });
    });

    await describe('a program', async () => {
        await it('runs next to others on the main loop, and is killed at its limit', async () => {
            const [slow, quick] = await Promise.all([
                runProgramAsync(['sleep', '20'], { timeoutMs: 300 }),
                runProgramAsync(['cat'], { stdin: 'text', ownSession: true }),
            ]);
            expect([slow.status, slow.stderr]).toStrictEqual([-1, 'timed out after 300 ms']);
            expect([quick.ok, quick.stdout]).toStrictEqual([true, 'text']);
            expect((await runProgramAsync(['/nowhere/program'])).status).toBe(-1);
            // The program leads its own session, so a Ctrl+C at the terminal does not reach it.
            const own = await runProgramAsync(['sh', '-c', 'cut -d" " -f1,6 /proc/$$/stat'], {
                ownSession: true,
            });
            const [pid, session] = own.stdout.trim().split(' ');
            expect(session).toBe(pid);
        });

        await it('gets its input from bytes or a file and writes into a private file', async () => {
            await inDirectory((directory) => {
                const input = join(directory, 'in');
                const output = join(directory, 'out');
                writeFileSync(input, 'from a file');

                expect(runProgram(['cat'], { stdin: 'text' }).stdout).toBe('text');
                expect(runProgram(['cat'], { stdin: Uint8Array.of(0x41, 0xff) }).stdout).toBe('A\ufffd');
                runProgram(['echo', 'a longer text from before'], { stdoutPath: output });
                const result = runProgram(['cat'], { stdinPath: input, stdoutPath: output });
                expect([result.ok, result.stdout]).toStrictEqual([true, '']);
                expect(readFileSync(output, 'utf8')).toBe('from a file');
                expect(statSync(output).mode & 0o777).toBe(0o600);

                const limited = (text: string) =>
                    runProgram(['printf', '%s', text], { stdoutPath: output, maxFileBytes: 1024 });
                expect(limited('x'.repeat(1024)).ok).toBe(true);
                expect(statSync(output).size).toBe(1024);
                expect(limited('x'.repeat(100_000)).ok).toBe(false);
                expect(statSync(output).size < 4096).toBe(true);
            });
        });

        await it('reports its exit code, a signal and a program that does not exist', async () => {
            const script = (text: string) => runProgram(['sh', '-c', text]);
            expect([script('echo x >&2; exit 3').status, script('kill -9 $$').status]).toStrictEqual([3, -1]);
            expect(script('echo x >&2').stderr).toBe('x\n');
            expect(runProgram(['phone-bench-no-such-program']).status).toBe(-1);
        });

        await it('is killed after its timeout, also when a child of it holds the output', async () => {
            const start = Date.now();
            const result = runProgram(['sh', '-c', 'sleep 5; true'], { timeoutMs: 200 });
            expect(result.stderr).toBe('timed out after 200 ms');
            expect(Date.now() - start < 3000).toBe(true);
        });

        await it('can hold something until it is released', async () => {
            await inDirectory((directory) => {
                const mark = join(directory, 'released');
                const held = holdProgram(['sh', '-c', 'echo held; cat; touch "$0"', mark]);
                expect(held.firstLine).toBe('held');
                expect(existsSync(mark)).toBe(false);
                held.release();
                expect(existsSync(mark)).toBe(true);
                expect(holdProgram(['false']).firstLine).toBe('');
            });
        });
    });

    await describe('the bus', async () => {
        await it('lists devices with their port and skips interfaces and vanished ones', async () => {
            await inDirectory((root) => {
                const device = (name: string, attributes: Record<string, string>) => {
                    mkdirSync(join(root, name));
                    for (const [key, value] of Object.entries(attributes))
                        writeFileSync(join(root, name, key), `${value}\n`);
                };
                device('1-2.3', {
                    idVendor: '0955',
                    idProduct: '7321',
                    busnum: '1',
                    devnum: '12',
                    serial: 'S',
                });
                device('1-2:1.0', { idVendor: '0955' });
                device('2-1', { idVendor: '0955' });
                const [only, ...rest] = listUsb(root);
                expect(rest).toStrictEqual([]);
                expect([only?.name, only?.vendorId, only?.bus, only?.address, only?.serial]).toStrictEqual([
                    '1-2.3',
                    0x955,
                    1,
                    12,
                    'S',
                ]);
            });
        });
    });
};
