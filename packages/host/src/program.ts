// Running another program and reading its output.
//
// WHY NOT `node:child_process`. There is one in GJS through the gjsify
// polyfill, but `Gio.Subprocess` is what this bench already uses for git
// and the assembler (see syringe.ts), it needs no polyfill, and it gives
// the stdin pipe the login keyring needs: the secret goes in on stdin,
// never into argv where the process list would show it.
//
// THE TIMEOUT NEEDS A LOOP. A blocking `communicate` runs no main loop, so a
// GLib timeout next to it never fires, and a fastboot that hangs on a
// half-dead phone hangs the bench. So the program runs asynchronously on a
// main context of its own, which this file iterates: the caller still waits,
// and nothing else of the bench runs in between.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import { closeSync, openSync } from 'node:fs';

/** What a program did. */
export interface ProgramResult {
    /** Whether it exited with status 0. */
    readonly ok: boolean;
    /** Its exit status, or -1 when it was killed or did not start. */
    readonly status: number;
    /** What it wrote to stdout. */
    readonly stdout: string;
    /** What it wrote to stderr. */
    readonly stderr: string;
}

/** How to run a program. */
export interface ProgramOptions {
    /** Data for stdin; the stdin pipe is only opened when it is given. */
    readonly stdin?: string | Uint8Array;
    /** A file as stdin, instead of `stdin`. */
    readonly stdinPath?: string;
    /** A file for stdout, for output too large for memory; `stdout` is empty then. A new file is 0600. */
    readonly stdoutPath?: string;
    /** How large a file the program may write; one that writes more is killed. In steps of 512 bytes. */
    readonly maxFileBytes?: number;
    /** The working directory. */
    readonly cwd?: string;
    /** How long to wait before it is killed, in milliseconds (0 waits forever). */
    readonly timeoutMs?: number;
    /** Runs it in a session of its own: a Ctrl+C at the terminal ends the bench, not this program. */
    readonly ownSession?: boolean;
}

const decode = (bytes: GLib.Bytes | null): string => new TextDecoder().decode(bytes?.toArray());

/** Waits for one asynchronous call, or returns `undefined` after the timeout (0 waits forever). */
function waitFor<T>(
    timeoutMs: number,
    start: (cancellable: Gio.Cancellable, done: Gio.AsyncReadyCallback) => void,
    finish: (result: Gio.AsyncResult) => T,
): T | undefined {
    const context = new GLib.MainContext();
    const cancellable = new Gio.Cancellable();
    let answer: Gio.AsyncResult | undefined;
    let timedOut = false;
    let timer: GLib.Source | undefined;
    context.push_thread_default();
    try {
        if (timeoutMs > 0) {
            timer = GLib.timeout_source_new(timeoutMs);
            timer.set_callback(() => {
                timedOut = true;
                cancellable.cancel();
                return GLib.SOURCE_REMOVE;
            });
            timer.attach(context);
        }
        start(cancellable, (_source, result) => {
            answer = result;
        });
        while (answer === undefined) context.iteration(true);
    } finally {
        timer?.destroy();
        context.pop_thread_default();
    }
    try {
        return finish(answer);
    } catch (error) {
        if (timedOut) return undefined;
        throw error;
    }
}

const failure = (stderr: string): ProgramResult => ({ ok: false, status: -1, stdout: '', stderr });

const timedOut = (timeoutMs: number): ProgramResult => failure(`timed out after ${timeoutMs} ms`);

/** Sets the limit of the kernel for written files, then becomes the program. */
const LIMITED = 'ulimit -f "$1" && shift && exec "$@"';

/** Starts the program, or answers why it did not start. */
function start(argv: readonly string[], options: ProgramOptions): Gio.Subprocess | ProgramResult {
    const [program, ...args] = argv;
    if (program === undefined) return failure('no program to run');
    const launcher = new Gio.SubprocessLauncher({
        flags:
            Gio.SubprocessFlags.STDERR_PIPE |
            (options.stdoutPath === undefined ? Gio.SubprocessFlags.STDOUT_PIPE : 0) |
            (options.stdin === undefined ? 0 : Gio.SubprocessFlags.STDIN_PIPE),
    });
    if (options.cwd !== undefined) launcher.set_cwd(options.cwd);
    if (options.stdinPath !== undefined) launcher.set_stdin_file_path(options.stdinPath);
    try {
        if (options.stdoutPath !== undefined) {
            // GLib opens the file without truncating it, and creates it readable by others.
            closeSync(openSync(options.stdoutPath, 'w', 0o600));
            launcher.set_stdout_file_path(options.stdoutPath);
        }
        const limit =
            options.maxFileBytes === undefined
                ? []
                : ['sh', '-c', LIMITED, 'sh', String(Math.ceil(options.maxFileBytes / 512))];
        return launcher.spawnv([
            ...(options.ownSession === true ? ['setsid'] : []),
            ...limit,
            program,
            ...args,
        ]);
    } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
    }
}

function inputBytes({ stdin }: ProgramOptions): GLib.Bytes | null {
    if (stdin === undefined) return null;
    return new GLib.Bytes(typeof stdin === 'string' ? new TextEncoder().encode(stdin) : stdin);
}

function resultOf(
    subprocess: Gio.Subprocess,
    [, stdout, stderr]: [boolean, GLib.Bytes | null, GLib.Bytes | null],
): ProgramResult {
    return {
        ok: subprocess.get_successful(),
        status: subprocess.get_if_exited() ? subprocess.get_exit_status() : -1,
        stdout: decode(stdout),
        stderr: decode(stderr),
    };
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
    const subprocess = start(argv, options);
    if (!(subprocess instanceof Gio.Subprocess)) return subprocess;
    const timeoutMs = options.timeoutMs ?? 30_000;
    const output = waitFor(
        timeoutMs,
        (cancellable, done) =>
            subprocess.communicate_async(
                inputBytes(options),
                cancellable,
                done as Gio.AsyncReadyCallback<Gio.Subprocess>,
            ),
        (result) => subprocess.communicate_finish(result),
    );
    if (output === undefined) {
        subprocess.force_exit();
        subprocess.wait(null);
        return timedOut(timeoutMs);
    }
    return resultOf(subprocess, output);
}

/**
 * `runProgram` on the main loop: other work goes on while the program runs.
 * For programs that take minutes, or several at once.
 */
export function runProgramAsync(
    argv: readonly string[],
    options: ProgramOptions = {},
): Promise<ProgramResult> {
    const subprocess = start(argv, options);
    if (!(subprocess instanceof Gio.Subprocess)) return Promise.resolve(subprocess);
    const timeoutMs = options.timeoutMs ?? 30_000;
    return new Promise((resolve) => {
        let late = false;
        let timer = 0;
        if (timeoutMs > 0) {
            timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
                late = true;
                timer = 0;
                subprocess.force_exit();
                // A grandchild can hold the pipes open: do not wait for their end.
                resolve(timedOut(timeoutMs));
                return GLib.SOURCE_REMOVE;
            });
        }
        subprocess.communicate_async(inputBytes(options), null, (_source, result) => {
            if (timer !== 0) GLib.source_remove(timer);
            let answer: ProgramResult;
            try {
                answer = resultOf(subprocess, subprocess.communicate_finish(result));
            } catch (error) {
                answer = failure(error instanceof Error ? error.message : String(error));
            }
            if (!late) resolve(answer);
        });
    });
}

/** A program that holds something for as long as its stdin is open. */
export interface HeldProgram {
    /** The first line it printed; empty when it ended without one. */
    readonly firstLine: string;
    /** Closes its stdin and waits for it to end; one that does not is killed. */
    release(): void;
}

/** Starts a program that prints a line once it holds what it was asked for. */
export function holdProgram(argv: readonly string[]): HeldProgram {
    const child = Gio.Subprocess.new(
        [...argv],
        Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
    );
    const output = new Gio.DataInputStream({ base_stream: child.get_stdout_pipe() as Gio.InputStream });
    return {
        firstLine: output.read_line_utf8(null)[0] ?? '',
        release(): void {
            try {
                child.get_stdin_pipe()?.close(null);
            } catch {
                // It ended first and took the pipe with it.
            }
            const ended = waitFor(
                15_000,
                (cancellable, done) =>
                    child.wait_async(cancellable, done as Gio.AsyncReadyCallback<Gio.Subprocess>),
                (result) => child.wait_finish(result),
            );
            if (ended === undefined) child.force_exit();
        },
    };
}

/** The path of a program on the PATH, or `undefined`. */
export function programPath(program: string): string | undefined {
    const found = GLib.find_program_in_path(program);
    return found === null ? undefined : found;
}
