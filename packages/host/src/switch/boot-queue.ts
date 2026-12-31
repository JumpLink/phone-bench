// The RCM boot queue: what hekate should do on the next RCM visits.
//
// WHY THIS FILE AND NOT A SHELL SCRIPT. switch-boot.sh and rcm-watch.sh in
// the switch-linux checkout read the same queue file: one line per visit,
// `#` comments ignored, the first line the next action and an empty queue
// the hekate menu. Reading, appending and clearing it needs no console, so the
// bench does it itself and the scripts keep working on the same file.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import GLib from 'gi://GLib';

/** What the queue says, as the MCP tools return it. */
export interface BootQueueRecord {
    readonly queue: string;
    readonly lines: readonly string[];
    readonly next_rcm_visit: string;
}

/** The answer to clearing the queue. */
export interface BootQueueClearRecord {
    readonly queue: string;
    readonly next_rcm_visit: string;
}

/** The environment variables the queue location depends on. */
export interface QueueEnvironment {
    readonly RCM_QUEUE?: string;
    readonly CACHE_DIR?: string;
    readonly XDG_CACHE_HOME?: string;
}

function processEnvironment(): QueueEnvironment {
    return {
        RCM_QUEUE: GLib.getenv('RCM_QUEUE') ?? undefined,
        CACHE_DIR: GLib.getenv('CACHE_DIR') ?? undefined,
        XDG_CACHE_HOME: GLib.getenv('XDG_CACHE_HOME') ?? undefined,
    };
}

/** The queue file: `$RCM_QUEUE`, else `$CACHE_DIR/rcm-queue`, else the XDG cache. */
export function bootQueuePath(environment: QueueEnvironment = processEnvironment()): string {
    if (environment.RCM_QUEUE) return environment.RCM_QUEUE;
    if (environment.CACHE_DIR) return join(environment.CACHE_DIR, 'rcm-queue');
    const cache = environment.XDG_CACHE_HOME || join(homedir(), '.cache');
    return join(cache, 'phone-bench', 'linux', 'rcm-queue');
}

/** The queued actions; an empty queue means the next visit opens the hekate menu. */
export function readBootQueue(path: string = bootQueuePath()): BootQueueRecord {
    const lines = existsSync(path)
        ? readFileSync(path, 'utf8')
              .split('\n')
              .map((line) => line.trim())
              .filter((line) => line !== '' && !line.startsWith('#'))
        : [];
    return { queue: path, lines, next_rcm_visit: lines[0] ?? 'menu' };
}

/** Adds one visit at the end of the queue. */
export function appendBootQueue(line: string, path: string = bootQueuePath()): void {
    mkdirSync(dirname(path), { recursive: true });
    const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
    // A hand-edited file may lack the last newline; the new line must not join the old one.
    const separator = text === '' || text.endsWith('\n') ? '' : '\n';
    appendFileSync(path, `${separator}${line}\n`);
}

/** Empties the queue, so the next jig restart opens the hekate menu. */
export function clearBootQueue(path: string = bootQueuePath()): BootQueueClearRecord {
    if (existsSync(path)) writeFileSync(path, '');
    return { queue: path, next_rcm_visit: 'menu' };
}
