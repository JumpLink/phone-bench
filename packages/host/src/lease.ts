// The device lease: one run at a time per device.
//
// WHY. Several agents share this host. On 2026-11-26 one of them flashed a
// kernel onto another agent's phone. So a run that changes a device holds
// its lease, and a second one is refused with the holder's own words.
//
// THE FORMAT IS SHARED. The lock file, its directory and its one line are
// those of `scripts/phone-lease`: an flock on
// `$XDG_RUNTIME_DIR/phone-bench/<id>.lock`. The two must see each other.
//
// WHY A HELPER PROCESS. GJS has no flock(2). `flock --no-fork` takes the
// lock and becomes `cat`, which lives until our end of its stdin closes. If
// this process dies, the kernel closes the pipe and the lock is free: no
// stale lock can survive a crash.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

import { _, BenchError, LeaseBusy, UsageError, fmt } from '@phone-bench/core';

import { runProgram } from './program.js';

const LEASE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** What `flock -E` answers when the lock is taken. */
const BUSY = 75;

/** One held lease; `release` gives it back. */
export interface Lease {
    release(): void;
}

function leaseDirectory(): string {
    const runtime = GLib.getenv('XDG_RUNTIME_DIR') || '/tmp';
    if (!runtime.startsWith('/')) throw new BenchError(_('XDG_RUNTIME_DIR must be an absolute path'));
    return join(runtime, 'phone-bench');
}

function leasePath(deviceId: string): string {
    if (!LEASE_ID.test(deviceId)) {
        throw new UsageError(fmt(_('invalid device identity: {id}'), { id: deviceId }));
    }
    return join(leaseDirectory(), `${deviceId}.lock`);
}

/** Refuses a path that is not ours: a link or a file of another user in /tmp. */
function requireOwn(path: string, kind: 'directory' | 'file'): boolean {
    let info;
    try {
        info = lstatSync(path);
    } catch (error) {
        if ((error as { code?: string }).code === 'ENOENT') return false;
        throw error;
    }
    const right = kind === 'directory' ? info.isDirectory() : info.isFile() && info.nlink === 1;
    if (!right || info.uid !== process.getuid?.()) {
        throw new BenchError(fmt(_('the lease path is not a private {kind}: {path}'), { kind, path }));
    }
    return true;
}

const oneLine = (text: string): string => text.split(/\s+/).filter(Boolean).join(' ');

function holderOf(path: string): string {
    return readFileSync(path, 'utf8').slice(0, 4096).trim() || _('unknown session');
}

/** Takes the lease of `deviceId`, or throws `LeaseBusy` with the holder. Release it in a `finally`. */
export function deviceLease(deviceId: string, purpose: string): Lease {
    const path = leasePath(deviceId);
    const why = oneLine(purpose);
    if (why === '') throw new UsageError(_('the lease purpose must not be empty'));
    mkdirSync(leaseDirectory(), { recursive: true, mode: 0o700 });
    requireOwn(leaseDirectory(), 'directory');
    chmodSync(leaseDirectory(), 0o700);
    if (!requireOwn(path, 'file')) writeFileSync(path, '', { mode: 0o600, flag: 'a' });

    const child = Gio.Subprocess.new(
        [
            // Ctrl+C at a terminal goes to its whole group; the lock must outlive it while a write goes on.
            'setsid',
            'flock',
            // Not at once: `leaseHolder` of another process may hold the lock for a moment.
            '--timeout',
            '1',
            '--conflict-exit-code',
            String(BUSY),
            '--no-fork',
            path,
            'sh',
            '-c',
            'echo held; exec cat',
        ],
        Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
    );
    const output = new Gio.DataInputStream({ base_stream: child.get_stdout_pipe() as Gio.InputStream });
    const [answer] = output.read_line_utf8(null);
    if (answer !== 'held') {
        child.wait(null);
        if (child.get_if_exited() && child.get_exit_status() === BUSY) {
            throw new LeaseBusy(
                fmt(_('{device} is leased: {holder}'), { device: deviceId, holder: holderOf(path) }),
            );
        }
        throw new BenchError(fmt(_('cannot take the lease of {device}'), { device: deviceId }));
    }
    const session = oneLine(GLib.getenv('OPENCODE_SESSION_ID') || String(process.pid));
    const since = GLib.DateTime.new_now_local().format('%H:%M:%S') ?? '';
    writeFileSync(path, `session=${session} since=${since} purpose=${why}\n`);
    let held = true;
    return {
        release(): void {
            if (!held) return;
            held = false;
            writeFileSync(path, '');
            child.get_stdin_pipe()?.close(null);
            child.wait(null);
        },
    };
}

/** Runs `work` while holding the lease. */
export async function withLease<T>(
    deviceId: string,
    purpose: string,
    work: () => Promise<T> | T,
): Promise<T> {
    const lease = deviceLease(deviceId, purpose);
    try {
        return await work();
    } finally {
        lease.release();
    }
}

/** Who holds the lease, or `null`. Creates no lock file. */
export function leaseHolder(deviceId: string): string | null {
    const path = leasePath(deviceId);
    if (!requireOwn(leaseDirectory(), 'directory') || !requireOwn(path, 'file')) return null;
    const probe = runProgram([
        'flock',
        '--shared',
        '--nonblock',
        '--conflict-exit-code',
        String(BUSY),
        path,
        'true',
    ]);
    return probe.status === BUSY ? holderOf(path) : null;
}

/** Whether any device of this computer is leased, by the bench or by scripts/phone-lease. */
export function anyLeaseHeld(): boolean {
    if (!requireOwn(leaseDirectory(), 'directory')) return false;
    return readdirSync(leaseDirectory())
        .filter((name) => name.endsWith('.lock'))
        .map((name) => name.slice(0, -'.lock'.length))
        .some((id) => LEASE_ID.test(id) && leaseHolder(id) !== null);
}
