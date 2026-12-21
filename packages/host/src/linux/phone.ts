// A Linux phone as seen over SSH.
//
// THE SUDO PASSWORD is read from a private file right before each command and
// goes to sudo's stdin only: never into an argument list, a log or an error.

import { readFileSync, statSync } from 'node:fs';

import {
    BackupError,
    INSTALLED_COMMAND,
    _,
    fmt,
    inhibitCommand,
    isSshHost,
    parseInstalled,
    sshArgv,
    sudoCommand,
} from '@phone-bench/core';
import type { DebPackage } from '@phone-bench/core';

import { holdProgram, runProgram } from '../program.js';
import type { HeldProgram, ProgramOptions, ProgramResult } from '../program.js';

/** Runs an ssh command line; a test passes a fake phone. */
export type Runner = (argv: readonly string[], options: ProgramOptions) => ProgramResult;
/** Starts an ssh command line that holds something. */
export type Holder = (argv: readonly string[]) => HeldProgram;
/** Tells a person what happens now. */
export type Say = (text: string) => void;

export interface PhoneOptions {
    readonly host: string;
    readonly sudoPasswordFile?: string | null;
    readonly runner?: Runner;
    readonly holder?: Holder;
    readonly say?: Say;
}

/** How one command runs. */
interface CallOptions extends Pick<ProgramOptions, 'stdin' | 'stdinPath' | 'stdoutPath'> {
    /** What the command does, for the error. */
    readonly what: string;
}
interface SudoOptions extends Pick<CallOptions, 'what' | 'stdoutPath'> {
    readonly args?: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The one line of a password file, without its line break. */
export function readPasswordFile(path: string): Uint8Array {
    let data: Uint8Array;
    try {
        data = readFileSync(path);
    } catch (error) {
        throw new BackupError(fmt(_('cannot read the password file: {error}'), { error: reason(error) }));
    }
    let end = data.length;
    while (end > 0 && (data[end - 1] === 0x0a || data[end - 1] === 0x0d)) end -= 1;
    return data.slice(0, end);
}

export class Phone {
    readonly say: Say;
    private readonly options: PhoneOptions;
    private homeDirectory: string | undefined;

    constructor(options: PhoneOptions) {
        if (!isSshHost(options.host)) {
            throw new BackupError(fmt(_('not a host: {host}'), { host: options.host }));
        }
        this.options = options;
        this.say = options.say ?? (() => undefined);
    }

    /** The sudo password. A file that others can read is refused. */
    sudoPassword(): Uint8Array {
        const path = this.options.sudoPasswordFile;
        if (!path) {
            throw new BackupError(_('no sudo password file: pass --sudo-password-file or set SUDO_PW_FILE'));
        }
        let info;
        try {
            info = statSync(path);
        } catch (error) {
            throw new BackupError(
                fmt(_('cannot read the sudo password file: {error}'), { error: reason(error) }),
            );
        }
        if (!info.isFile() || (info.mode & 0o077) !== 0) {
            throw new BackupError(
                fmt(_('{path} must be a regular file readable by you only (mode 600)'), { path }),
            );
        }
        return readPasswordFile(path);
    }

    /** Runs a command, whatever its exit code. A backup takes as long as it takes: there is no timeout. */
    try(command: string, options: Omit<CallOptions, 'what'> = {}): ProgramResult {
        const run = this.options.runner ?? runProgram;
        return run(sshArgv(this.options.host, command), { ...options, timeoutMs: 0 });
    }

    /** Runs a command and returns its output; a failure is an error. */
    ssh(command: string, { what, ...options }: CallOptions): string {
        const result = this.try(command, options);
        if (result.status !== 0) {
            const detail = result.stderr.trim().slice(-400);
            throw new BackupError(
                fmt(_('{what} failed ({status}): {detail}'), { what, status: result.status, detail }),
            );
        }
        return result.stdout;
    }

    /** Runs a shell script as root and returns its output. */
    sudo(script: string, { what, stdoutPath, args, env }: SudoOptions): string {
        const password = this.sudoPassword();
        const stdin = new Uint8Array(password.length + 1);
        stdin.set(password);
        stdin[password.length] = 0x0a;
        return this.ssh(sudoCommand(script, args, env), { what, stdin, stdoutPath });
    }

    /** The home directory of the phone's user. */
    home(): string {
        if (this.homeDirectory === undefined) {
            const home = this.ssh('printf %s "$HOME"', { what: _('reading the home directory') }).trim();
            if (!home.startsWith('/')) {
                throw new BackupError(_('the phone did not report a home directory'));
            }
            this.homeDirectory = home;
        }
        return this.homeDirectory;
    }

    installedPackages(): DebPackage[] {
        return parseInstalled(this.ssh(INSTALLED_COMMAND, { what: 'dpkg-query' }));
    }

    /**
     * Keeps the phone awake while `work` runs.
     *
     * A restore once stalled at 1.2 GB when the phone suspended. The
     * inhibitor lives as long as its SSH session.
     */
    async withInhibitor<T>(why: string, work: () => Promise<T> | T): Promise<T> {
        const held = (this.options.holder ?? holdProgram)(sshArgv(this.options.host, inhibitCommand(why)));
        try {
            if (held.firstLine.trim() !== 'held') {
                throw new BackupError(
                    _('the phone did not grant a sleep inhibitor (systemd-inhibit missing or refused)'),
                );
            }
            this.say(_('sleep inhibitor held on the phone'));
            return await work();
        } finally {
            held.release();
        }
    }
}
