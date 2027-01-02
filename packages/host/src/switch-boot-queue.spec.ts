// The RCM boot queue, without a console: where the file is and what it says.
//
// WHAT IS TESTED HERE. The environment variables decide the path; the file
// lives in a temporary directory; nothing touches the real cache.

import { describe, expect, it } from '@gjsify/unit';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import { startJob } from './jobs.js';
import { appendBootQueue, bootQueuePath, clearBootQueue, readBootQueue } from './switch/boot-queue.js';
import type { Ssh } from './switch/root-install.js';
import { switchBoot } from './switch/switch-boot.js';

/** An SSH that records what it is asked and answers the given statuses in turn. */
function fakeSsh(...statuses: number[]) {
    const calls: { command: string; host?: string }[] = [];
    const run: Ssh = (command, options) => {
        calls.push({ command, host: options?.host });
        const status = statuses[calls.length - 1] ?? 0;
        const encode = (text: string) => new TextEncoder().encode(text);
        return { status, stdout: encode('r2p: ok\n'), stderr: encode(status === 0 ? '' : 'no r2p device\n') };
    };
    return { calls, run };
}

/** Runs `work` with a queue path in a directory that is removed afterwards. */
async function withQueue(work: (path: string) => Promise<void> | void): Promise<void> {
    const directory = mkdtempSync(join(tmpdir(), 'phone-bench-queue-'));
    try {
        await work(join(directory, 'sub', 'rcm-queue'));
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

export default async () => {
    await describe('the RCM boot queue path', async () => {
        await it('follows RCM_QUEUE, then CACHE_DIR, then the XDG cache', () => {
            expect(bootQueuePath({ RCM_QUEUE: '/run/queue' })).toBe('/run/queue');
            expect(bootQueuePath({ RCM_QUEUE: '/run/queue', CACHE_DIR: '/cache' })).toBe('/run/queue');
            expect(bootQueuePath({ CACHE_DIR: '/cache' })).toBe(join('/cache', 'rcm-queue'));
            expect(bootQueuePath({ XDG_CACHE_HOME: '/xdg' })).toBe(
                join('/xdg', 'phone-bench/linux/rcm-queue'),
            );
            expect(bootQueuePath({})).toBe(join(homedir(), '.cache', 'phone-bench/linux/rcm-queue'));
        });
    });

    await describe('the RCM boot queue file', async () => {
        await it('is empty and opens the menu when the file is missing', () => {
            const directory = mkdtempSync(join(tmpdir(), 'phone-bench-queue-'));
            expect(readBootQueue(join(directory, 'rcm-queue'))).toStrictEqual({
                queue: join(directory, 'rcm-queue'),
                lines: [],
                next_rcm_visit: 'menu',
            });
            rmSync(directory, { recursive: true, force: true });
        });

        await it('skips blank lines and comments, and the first line is the next visit', () => {
            const directory = mkdtempSync(join(tmpdir(), 'phone-bench-queue-'));
            const path = join(directory, 'rcm-queue');
            writeFileSync(path, '# jig boot\n\nid VIBERAM\nums sd\n');
            expect(readBootQueue(path)).toStrictEqual({
                queue: path,
                lines: ['id VIBERAM', 'ums sd'],
                next_rcm_visit: 'id VIBERAM',
            });
            rmSync(directory, { recursive: true, force: true });
        });

        await it('clears an existing queue and never creates one', () => {
            const directory = mkdtempSync(join(tmpdir(), 'phone-bench-queue-'));
            const path = join(directory, 'rcm-queue');
            writeFileSync(path, 'id VIBERAM\n');
            expect(clearBootQueue(path)).toStrictEqual({ queue: path, next_rcm_visit: 'menu' });
            expect(readBootQueue(path).lines).toStrictEqual([]);

            const missing = join(directory, 'missing');
            clearBootQueue(missing);
            expect(existsSync(missing)).toBe(false);
            rmSync(directory, { recursive: true, force: true });
        });
    });

    await describe('appending to the RCM boot queue', async () => {
        await it('creates the file and keeps one line per visit', async () => {
            await withQueue((path) => {
                appendBootQueue('ums sd', path);
                appendBootQueue('menu', path);
                expect(readFileSync(path, 'utf8')).toBe('ums sd\nmenu\n');
                writeFileSync(path, 'id VIBERAM');
                appendBootQueue('menu', path);
                expect(readBootQueue(path).lines).toStrictEqual(['id VIBERAM', 'menu']);
            });
        });
    });

    await describe('switching the boot target', async () => {
        // The lease has its own tests; here it only notes who was leased.
        const leased: string[] = [];
        const lease = async <T>(id: string, _purpose: string, work: () => Promise<T> | T): Promise<T> => {
            leased.push(id);
            return work();
        };

        // No test reads the jobs of the real cache.
        const jobsRoot = join(tmpdir(), 'phone-bench-no-jobs');

        await it('only queues with queueOnly, in the lines rcm-watch.sh reads', async () => {
            await withQueue(async (queue) => {
                const ssh = fakeSsh();
                const options = { queueOnly: true, queue, run: ssh.run, lease, jobsRoot };
                expect(await switchBoot('id', 'VIBENXL', options)).toStrictEqual({
                    action: 'queued',
                    line: 'id VIBENXL',
                    queue,
                });
                await switchBoot('ums', undefined, options);
                await switchBoot('menu', undefined, options);
                expect(readBootQueue(queue).lines).toStrictEqual(['id VIBENXL', 'ums sd', 'menu']);
                expect(ssh.calls.length).toBe(0);
            });
        });

        await it('queues when no Linux answers on SSH', async () => {
            await withQueue(async (queue) => {
                const ssh = fakeSsh(255);
                const record = await switchBoot('menu', undefined, { queue, run: ssh.run, lease, jobsRoot });
                expect(record.action).toBe('queued');
                expect(readBootQueue(queue).lines).toStrictEqual(['menu']);
                expect(ssh.calls.length).toBe(1);
            });
        });

        await it('warm-reboots a running Linux under its lease and leaves the queue alone', async () => {
            await withQueue(async (queue) => {
                const ssh = fakeSsh(0, 0);
                leased.length = 0;
                const record = await switchBoot('id', 'VIBENXL', {
                    queue,
                    run: ssh.run,
                    lease,
                    address: '192.0.2.7',
                    jobsRoot,
                });
                expect(record).toStrictEqual({ action: 'rebooted', line: 'id VIBENXL', output: ['r2p: ok'] });
                expect(leased).toStrictEqual(['switch-linux']);
                expect(ssh.calls[1]?.host).toBe('root@192.0.2.7');
                const script = ssh.calls[1]?.command ?? '';
                expect(script.includes("printf %s 'self' > $d/action")).toBe(true);
                expect(script.includes("printf %s 'VIBENXL' > $d/entry_id")).toBe(true);
                expect(script.includes('reboot -f')).toBe(true);
                expect(existsSync(queue)).toBe(false);
            });
        });

        await it('names the r2p action of the menu and of mass storage', async () => {
            for (const [target, action] of [
                ['menu', 'bootloader'],
                ['ums', 'ums'],
            ] as const) {
                const ssh = fakeSsh();
                await switchBoot(target, undefined, { run: ssh.run, lease, jobsRoot });
                expect(ssh.calls[1]?.command.includes(`printf %s '${action}' > $d/action`)).toBe(true);
            }
        });

        await it('reports a failed reboot and does not queue it', async () => {
            await withQueue(async (queue) => {
                const ssh = fakeSsh(0, 1);
                await expect(
                    switchBoot('menu', undefined, { queue, run: ssh.run, lease, jobsRoot }),
                ).rejects.toThrow(/no r2p device/);
                expect(existsSync(queue)).toBe(false);
            });
        });

        await it('refuses the warm reboot while a root install runs, but still queues', async () => {
            await withQueue(async (queue) => {
                const root = mkdtempSync(join(tmpdir(), 'phone-bench-jobs-'));
                try {
                    // This process stands in for the worker, so the job counts as running.
                    startJob(
                        root,
                        'install',
                        { worker: 'root-install', direction: 'install' },
                        () => process.pid,
                    );
                    const ssh = fakeSsh();
                    const options = { queue, run: ssh.run, lease, jobsRoot: root };
                    await expect(switchBoot('menu', undefined, options)).rejects.toThrow(/half written/);
                    expect(ssh.calls.length).toBe(0);
                    expect(existsSync(queue)).toBe(false);
                    const record = await switchBoot('menu', undefined, { ...options, queueOnly: true });
                    expect(record.action).toBe('queued');
                    expect(readBootQueue(queue).lines).toStrictEqual(['menu']);
                } finally {
                    rmSync(root, { recursive: true, force: true });
                }
            });
        });

        await it('reboots when the running job is not a root install', async () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-jobs-'));
            try {
                startJob(root, 'backup', { worker: 'sd-copy', direction: 'backup' }, () => process.pid);
                const ssh = fakeSsh();
                const record = await switchBoot('menu', undefined, { run: ssh.run, lease, jobsRoot: root });
                expect(record.action).toBe('rebooted');
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it('refuses a missing or unsafe entry ID before anything happens', async () => {
            await withQueue(async (queue) => {
                const ssh = fakeSsh();
                const options = { queue, run: ssh.run, lease, jobsRoot };
                await expect(switchBoot('id', undefined, options)).rejects.toThrow(/needs an entry ID/);
                for (const id of ['TOOLONG1', "a'b", 'a b', 'a\nb']) {
                    await expect(switchBoot('id', id, options)).rejects.toThrow(/1 to 7/);
                }
                await expect(switchBoot('rcm', undefined, options)).rejects.toThrow(/unknown boot target/);
                expect(ssh.calls.length).toBe(0);
                expect(existsSync(queue)).toBe(false);
            });
        });
    });
};
