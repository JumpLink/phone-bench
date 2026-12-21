// A Linux phone as seen over SSH.
//
// THE SUDO PASSWORD is read from a private file right before each command and
// goes to sudo's stdin only: never into an argument list, a log or an error.

import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    BackupError,
    INSTALLED_COMMAND,
    _,
    fmt,
    PROBE_COMMAND,
    hostKeyAlias,
    inhibitCommand,
    isHostKeyRefusal,
    isSshHost,
    parseInstalled,
    sshArgv,
    sudoCommand,
} from '@phone-bench/core';
import type { DebPackage, SshTarget } from '@phone-bench/core';

import { holdProgram, runProgram } from '../program.js';
import type { HeldProgram, ProgramOptions, ProgramResult } from '../program.js';
import {
    defaultKnownHostsDirectory,
    forgetHostKey,
    pinHostKeys,
    prepareKnownHosts,
    storedKeys,
} from './known-hosts.js';

/** Runs an ssh command line; a test passes a fake phone. */
export type Runner = (argv: readonly string[], options: ProgramOptions) => ProgramResult;
/** Starts an ssh command line that holds something. */
export type Holder = (argv: readonly string[]) => HeldProgram;
/** Tells a person what happens now. */
export type Say = (text: string) => void;

export interface PhoneOptions {
    readonly host: string;
    /** The lease name; the phone's host key is filed under it. */
    readonly device: string;
    /** Holds one known_hosts file per device. Default: `~/.config/phone-bench/known_hosts.d`. */
    readonly knownHostsDirectory?: string;
    /** Forget the stored key first, for the first connection after a reinstall. */
    readonly acceptNewHostKey?: boolean;
    /** With `acceptNewHostKey`: the `SHA256:` fingerprint a person read on the phone; another key is refused. */
    readonly hostKeyFingerprint?: string;
    /** Trust no key on first contact: only a stored one, or one with `hostKeyFingerprint`. */
    readonly strictHostKey?: boolean;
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
    readonly target: SshTarget;
    private homeDirectory: string | undefined;
    private prepared = false;

    constructor(options: PhoneOptions) {
        if (!isSshHost(options.host)) {
            throw new BackupError(fmt(_('not a host: {host}'), { host: options.host }));
        }
        this.options = options;
        this.say = options.say ?? (() => undefined);
        this.target = {
            host: options.host,
            alias: hostKeyAlias(options.device),
            knownHostsFile: join(options.knownHostsDirectory ?? defaultKnownHostsDirectory(), options.device),
            strict: options.strictHostKey === true,
        };
    }

    /** The ssh command line; the first one forgets the old key when asked to. */
    private argv(command: string): string[] {
        if (!this.prepared) {
            prepareKnownHosts(this.target.knownHostsFile);
            this.prepared = true;
            if (this.options.acceptNewHostKey) this.acceptNewKey();
        }
        return sshArgv(this.target, command);
    }

    /**
     * Stores the key the phone shows now in place of the stored one.
     *
     * With a fingerprint, a connection that runs nothing writes the key into
     * a scratch file. Only a key with that fingerprint replaces the stored
     * one; on a mismatch the stored key stays. Without a fingerprint the old
     * key is forgotten and the next connection trusts the one it sees.
     */
    private acceptNewKey(): void {
        const { knownHostsFile, alias } = this.target;
        const expected = this.options.hostKeyFingerprint;
        if (expected === undefined) {
            if (this.target.strict) {
                throw new BackupError(_('a new host key needs the fingerprint read on the phone'));
            }
            forgetHostKey(knownHostsFile, alias);
            this.say(_('forgot the stored host key; the next connection stores the one the phone shows'));
            return;
        }
        const scratch = mkdtempSync(join(tmpdir(), 'phone-bench-hostkey-'));
        try {
            const probe = { ...this.target, knownHostsFile: join(scratch, 'known_hosts'), strict: false };
            const run = this.options.runner ?? runProgram;
            const { status } = run(sshArgv(probe, PROBE_COMMAND), { timeoutMs: 0 });
            const shown = storedKeys(probe.knownHostsFile, alias);
            const matching = shown.filter(({ fingerprint }) => fingerprint === expected);
            if (status !== 0 || matching.length === 0) {
                // An agent must not learn the key it would have to name: it could
                // pass it back. Only a person on the command line sees it.
                if (this.target.strict) {
                    throw new BackupError(
                        _(
                            "the phone's host key does not have the fingerprint read on it; nothing was sent to it",
                        ),
                    );
                }
                const keys = shown.map(({ type, fingerprint }) => `${type} ${fingerprint}`).join(', ');
                throw new BackupError(
                    fmt(_('the phone shows the host key {keys}, not {expected}; nothing was sent to it'), {
                        keys: keys || _('none'),
                        expected,
                    }),
                );
            }
            pinHostKeys(knownHostsFile, alias, matching);
        } finally {
            rmSync(scratch, { recursive: true, force: true });
        }
        this.say(fmt(_('stored the new host key {fingerprint}'), { fingerprint: expected }));
    }

    /** The sudo password. A file that others can read, or of more than one line, is refused. */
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
        // Everything in the file goes to the phone. A file of several lines is
        // not a password: it may be a key that was named by mistake.
        const password = readPasswordFile(path);
        if (password.length === 0 || password.includes(0x0a) || password.includes(0x0d)) {
            throw new BackupError(fmt(_('{path} must hold one line: the sudo password'), { path }));
        }
        return password;
    }

    /** Runs a command, whatever its exit code. A backup takes as long as it takes: there is no timeout. */
    try(command: string, options: Omit<CallOptions, 'what'> = {}): ProgramResult {
        const run = this.options.runner ?? runProgram;
        return run(this.argv(command), { ...options, timeoutMs: 0 });
    }

    /** Runs a command and returns its output; a failure is an error. */
    ssh(command: string, { what, ...options }: CallOptions): string {
        const result = this.try(command, options);
        if (result.status !== 0 && isHostKeyRefusal(result.stderr)) {
            throw new BackupError(
                _(
                    "the phone's SSH host key is not the stored one, or none is stored. If the phone is new or was reinstalled, read its fingerprint on the phone (ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub) and run again with --accept-new-host-key --host-key-fingerprint SHA256:...",
                ),
            );
        }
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
        const held = (this.options.holder ?? holdProgram)(this.argv(inhibitCommand(why)));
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
