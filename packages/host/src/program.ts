// Running another program and reading its output.
//
// WHY NOT `node:child_process`. There is one in GJS through the gjsify
// polyfill, but `Gio.Subprocess` is what this bench already uses for git
// and the assembler (see syringe.ts), it needs no polyfill, and it gives
// the stdin pipe the login keyring needs: the secret goes in on stdin,
// never into argv where the process list would show it.
//
// A timeout is a Cancellable that a GLib timeout fires: a fastboot that
// hangs on a half-dead phone must not hang the bench.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

/** What a program did. */
export interface ProgramResult {
    /** Whether it exited with status 0. */
    readonly ok: boolean;
    /** Its exit status, or -1 when it was killed. */
    readonly status: number;
    /** What it wrote to stdout. */
    readonly stdout: string;
    /** What it wrote to stderr. */
    readonly stderr: string;
}

/** How to run a program. */
export interface ProgramOptions {
    /** Text for stdin; the stdin pipe is only opened when it is given. */
    readonly stdin?: string;
    /** The working directory. */
    readonly cwd?: string;
    /** How long to wait before it is killed, in milliseconds (0 waits forever). */
    readonly timeoutMs?: number;
}

/**
 * Runs a program and waits for it.
 *
 * The output is captured, never printed: the bench's own output is the
 * report, and a program that writes into it makes the report unreadable.
 * A non-zero exit is a RESULT, not an exception: fastboot answers many
 * questions with one.
 */
export function runProgram(argv: readonly string[], options: ProgramOptions = {}): ProgramResult {
    const [program, ...args] = argv;
    if (program === undefined) {
        return { ok: false, status: -1, stdout: '', stderr: 'no program to run' };
    }
    const flags =
        Gio.SubprocessFlags.STDOUT_PIPE |
        Gio.SubprocessFlags.STDERR_PIPE |
        (options.stdin !== undefined ? Gio.SubprocessFlags.STDIN_PIPE : Gio.SubprocessFlags.NONE);
    const launcher = new Gio.SubprocessLauncher({ flags });
    if (options.cwd !== undefined) launcher.set_cwd(options.cwd);

    let subprocess: Gio.Subprocess;
    try {
        subprocess = launcher.spawnv([program, ...args]);
    } catch (error) {
        return {
            ok: false,
            status: -1,
            stdout: '',
            stderr: error instanceof Error ? error.message : String(error),
        };
    }

    const timeoutMs = options.timeoutMs ?? 30_000;
    const cancellable = new Gio.Cancellable();
    let sourceId = 0;
    if (timeoutMs > 0) {
        sourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
            cancellable.cancel();
            subprocess.force_exit();
            return false;
        });
    }
    try {
        const [ok, stdout, stderr] = subprocess.communicate_utf8(options.stdin ?? null, cancellable);
        return {
            ok: ok && subprocess.get_successful(),
            status: subprocess.get_exit_status(),
            stdout,
            stderr,
        };
    } catch {
        subprocess.wait(null);
        return { ok: false, status: -1, stdout: '', stderr: `timed out after ${timeoutMs} ms` };
    } finally {
        if (sourceId !== 0) GLib.source_remove(sourceId);
    }
}

/** The path of a program on the PATH, or `undefined`. */
export function programPath(program: string): string | undefined {
    const found = GLib.find_program_in_path(program);
    return found === null ? undefined : found;
}
