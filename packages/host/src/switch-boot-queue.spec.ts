// The RCM boot queue, without a console: where the file is and what it says.
//
// WHAT IS TESTED HERE. The environment variables decide the path; the file
// lives in a temporary directory; nothing touches the real cache.

import { describe, expect, it } from '@gjsify/unit';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { bootQueuePath, clearBootQueue, readBootQueue } from './switch/boot-queue.js';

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
};
