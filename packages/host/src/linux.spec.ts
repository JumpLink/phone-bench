// The backup of a Linux phone against a fake phone, ported from
// tools/phone-bench/test_linux_backup.py.

import { describe, expect, it } from '@gjsify/unit';
import GLib from 'gi://GLib';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    BackupError,
    HOME_EXCLUDES,
    HOST_KEYS_COMMAND,
    KNOWN_SOURCES,
    NotFound,
    sha256Hex,
} from '@phone-bench/core';
import type { FetchBytes } from '@phone-bench/core';

import { finishJob, jobStatus } from './jobs.js';
import { linuxDevice } from './linux/devices.js';
import type { JobRecord } from './jobs.js';
import { rekeyKeyring } from './linux/keyring.js';
import { Phone } from './linux/phone.js';
import type { PhoneOptions, Runner } from './linux/phone.js';
import { restoreConfirmationOf, restoreSnapshot } from './linux/restore.js';
import type { RestoreOptions } from './linux/restore.js';
import { linuxParams, linuxWorker, packageDownloader, runLinux, startLinuxJob } from './linux/run.js';
import type { LinuxRequest, LinuxSeams } from './linux/run.js';
import { takeSnapshot } from './linux/snapshot.js';
import { SNAPSHOT_FILES, loadSnapshot, verifyManifest, writeManifest } from './linux/store.js';
import type { HttpRequest, HttpResponse } from './http.js';
import type { ProgramOptions, ProgramResult } from './program.js';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
/** The known_hosts files of every fake phone; never the real config directory. */
const KNOWN_HOSTS_DIRECTORY = mkdtempSync(join(tmpdir(), 'phone-bench-known-'));
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJrmDTvNF+aIoQvjZl2ypkiOZJSjZQ8Jc68H6cpEPM9x';
const FINGERPRINT = 'SHA256:MSM5K1jQ3HJ4grfxjaRGr1o40qL2ds3+roJdIUJMTlQ';
const mode = (path: string): number => statSync(path).mode & 0o777;
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

async function inDirectory(fn: (directory: string) => Promise<void> | void): Promise<void> {
    const directory = mkdtempSync(join(tmpdir(), 'phone-bench-linux-'));
    try {
        await fn(directory);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

async function failure(work: () => Promise<unknown> | unknown): Promise<Error | undefined> {
    try {
        await work();
    } catch (error) {
        return error as Error;
    }
    return undefined;
}

const done = (stdout = '', status = 0, stderr = ''): ProgramResult => ({
    ok: status === 0,
    status,
    stdout,
    stderr,
});

interface Call {
    readonly command: string;
    readonly options: ProgramOptions;
}

const PYTHON_SSH_OPTIONS = [
    'BatchMode=yes',
    'StrictHostKeyChecking=no',
    'UserKnownHostsFile=/dev/null',
    'LogLevel=ERROR',
    'ConnectTimeout=10',
    'ServerAliveInterval=15',
    'ServerAliveCountMax=8',
].flatMap((option) => ['-o', option]);

/** Answers by a substring of the ssh command; records every call. */
class FakePhone {
    readonly calls: Call[] = [];
    readonly argv: (readonly string[])[] = [];
    readonly holds: { firstLine: string; released: boolean }[] = [];
    grant = 'held';
    private readonly answers: Record<string, string | ProgramResult>;

    constructor(answers: Record<string, string | ProgramResult> = {}) {
        this.answers = answers;
    }

    readonly runner: Runner = (argv, options) => {
        const command = argv.at(-1) as string;
        this.argv.push(argv);
        this.calls.push({ command, options });
        const found = Object.entries(this.answers).find(([part]) => command.includes(part))?.[1];
        const result = typeof found === 'string' ? done(found) : (found ?? done('tar-bytes'));
        if (options.stdoutPath !== undefined) {
            writeFileSync(options.stdoutPath, result.stdout, { mode: 0o600 });
        }
        return found === undefined || options.stdoutPath !== undefined ? { ...result, stdout: '' } : result;
    };

    readonly holder = (argv: readonly string[]) => {
        this.argv.push(argv);
        const hold = { firstLine: this.grant, released: false };
        this.holds.push(hold);
        return {
            firstLine: hold.firstLine,
            release: () => {
                hold.released = true;
            },
        };
    };

    connect(sudoPasswordFile?: string, options: Partial<PhoneOptions> = {}): Phone {
        const { runner, holder } = this;
        return new Phone({
            host: 'user@phone.local',
            device: 'fajita',
            knownHostsDirectory: KNOWN_HOSTS_DIRECTORY,
            runner,
            holder,
            sudoPasswordFile,
            ...options,
        });
    }

    get commands(): string[] {
        return this.calls.map((call) => call.command);
    }

    /**
     * The SHA-256 of every ssh command line, to compare with the Python
     * prototype. The ssh options are Python's in the hash: phone-bench checks
     * the host key, Python did not. Every call must carry the same options.
     * `added` are commands Python never sent.
     */
    transcript(added: readonly string[] = []): string {
        const options = new Set(this.argv.map((argv) => JSON.stringify(argv.slice(0, -2))));
        expect(options.size).toBe(1);
        expect([...options][0]?.includes('StrictHostKeyChecking=accept-new')).toBe(true);
        const python = this.argv
            .filter((argv) => !added.includes(argv.at(-1) as string))
            .map((argv) => ['ssh', ...PYTHON_SSH_OPTIONS, ...argv.slice(-2)]);
        return sha256Hex(utf8(JSON.stringify(python)));
    }
}

function passwordFile(directory: string, text = 'hunter2\n', name = 'pw'): string {
    const path = join(directory, name);
    writeFileSync(path, text);
    chmodSync(path, 0o600);
    return path;
}

const POLICY = `bash:
  Installed: 5.2-1
  Candidate: 5.2-1
  Version table:
 *** 5.2-1 500
        500 http://deb.example/debian trixie/main arm64 Packages
        100 /var/lib/dpkg/status
curlew:
  Installed: 1.2.3
  Candidate: 1.2.3
  Version table:
 *** 1.2.3 100
        100 /var/lib/dpkg/status
`;
const BASE_ANSWERS = {
    'printf %s "$HOME"': '/home/user',
    'du -sb': '1000\n',
    "dpkg-query -W -f '${Package}\\t":
        'bash\t5.2-1\tarm64\tii \ncurlew\t1.2.3\tarm64\tii \nold\t1\tall\trc \n',
    'xargs apt-cache policy': POLICY,
    'flatpak list': 'system\tflathub\torg.example.App\tstable\n',
    'list-unit-files': 'curlew-daemon.service enabled enabled\n',
};
const COUNTED = { 'sh -c': 'keyrings 1\nhome-files 7\n' };
const UPLOADS = '/tmp/phone-bench.AbC12345';
const RESTORE_ANSWERS = {
    'mktemp -d': `${UPLOADS}\n`,
    'printf %s "$HOME"': '/home/user',
    'cat /etc/ssh/ssh_host_': 'ssh-ed25519 AAAArestored root@phone\n',
    "dpkg-query -W -f '${Package}\\t": 'bash\t5.2-1\tarm64\tii \n',
    'apt-cache policy vim': 'vim:\n  Installed: (none)\n  Candidate: 9\n',
    'flatpak list': '',
    'sh -c': 'keyrings 1\nhome-files 9\n',
};

/** A snapshot as the Python prototype writes one. */
function makeSnapshot(
    directory: string,
    { source = KNOWN_SOURCES.curlew as object | null, counts = 'keyrings 1\nhome-files 7\n' } = {},
): string {
    const path = join(directory, 'snap');
    mkdirSync(path);
    const write = (name: string, text: string) => writeFileSync(join(path, name), text);
    const deb = (name: string, version: string) => ({ name, version, arch: 'arm64' });
    write('home.tar', 'h');
    write('system.tar', 's');
    write(
        'packages.json',
        JSON.stringify({
            apt: [deb('bash', '5.2-1'), deb('vim', '9')],
            outside: [{ ...deb('curlew', '1.2.3'), source }],
        }),
    );
    write(
        'flatpaks.json',
        '[{"installation": "system", "origin": "flathub", "application": "org.example.App", "branch": "stable"}]',
    );
    write('units.txt', 'curlew-daemon.service\n');
    write('counts.txt', counts);
    write('snapshot.json', JSON.stringify({ excludes: HOME_EXCLUDES }));
    writeManifest(path);
    return path;
}

const debsOnly: FetchBytes = async (url) => {
    if (url.endsWith('.deb')) return utf8('deb');
    throw new NotFound(url);
};
/** Each deb with the checksum file next to it. */
const debsWithSums: FetchBytes = async (url) => {
    if (url.endsWith('.deb.sha256')) return utf8(`${sha256Hex(utf8('deb'))}  x.deb\n`);
    return debsOnly(url);
};

export default async () => {
    try {
        await tests();
    } finally {
        rmSync(KNOWN_HOSTS_DIRECTORY, { recursive: true, force: true });
    }
};

async function tests(): Promise<void> {
    await describe('a Linux phone over SSH', async () => {
        await it('gets the sudo password on stdin, never in a command', async () => {
            await inDirectory((directory) => {
                const fake = new FakePhone();
                fake.connect(passwordFile(directory)).sudo('true', { what: 'x', args: ['arg'] });
                const [call] = fake.calls;
                expect(new TextDecoder().decode(call?.options.stdin as Uint8Array)).toBe('hunter2\n');
                expect(call?.command).toBe("sudo -S -p '' sh -c true sh arg");
            });
        });

        await it('refuses a password file others can read, and none at all', async () => {
            await inDirectory(async (directory) => {
                const path = passwordFile(directory);
                chmodSync(path, 0o644);
                for (const file of [path, directory, join(directory, 'none'), undefined]) {
                    const fake = new FakePhone();
                    const error = await failure(() => fake.connect(file).sudo('true', { what: 'x' }));
                    expect(error instanceof BackupError).toBe(true);
                    expect(error?.message.includes('hunter2')).toBe(false);
                    expect(fake.calls.length).toBe(0);
                }
            });
        });

        await it('refuses a sudo password file of more than one line, or an empty one', async () => {
            await inDirectory(async (directory) => {
                const key =
                    '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----\n';
                for (const text of [key, 'a\rb\n', '\n', '']) {
                    const fake = new FakePhone();
                    const path = passwordFile(directory, text);
                    const error = await failure(() => fake.connect(path).sudo('true', { what: 'x' }));
                    expect(error?.message.includes('one line')).toBe(true);
                    expect(error?.message.includes('PRIVATE')).toBe(false);
                    expect(fake.calls.length).toBe(0);
                }
                const crlf = new FakePhone();
                crlf.connect(passwordFile(directory, 'hunter2\r\n')).sudo('true', { what: 'x' });
                expect(new TextDecoder().decode(crlf.calls[0]?.options.stdin as Uint8Array)).toBe(
                    'hunter2\n',
                );
            });
        });

        await it('stays awake while the work runs, also when it fails', async () => {
            const fake = new FakePhone();
            await fake.connect().withInhibitor('test', () => {
                expect(fake.holds[0]?.released).toBe(false);
            });
            const error = await failure(() =>
                fake.connect().withInhibitor('test', () => {
                    throw new Error('broken');
                }),
            );
            expect(error?.message).toBe('broken');
            expect(fake.holds.map((hold) => hold.released)).toStrictEqual([true, true]);
        });

        await it('is not touched when it refuses the inhibitor', async () => {
            const fake = new FakePhone();
            fake.grant = '';
            let ran = false;
            const error = await failure(() =>
                fake.connect().withInhibitor('test', () => {
                    ran = true;
                }),
            );
            expect(error instanceof BackupError).toBe(true);
            expect(ran).toBe(false);
        });

        await it('is not a host that ssh reads as an option', async () => {
            expect(() => new Phone({ host: '-oProxyCommand=x', device: 'fajita' })).toThrow(/not a host/);
        });

        await it('is refused when its host key changed, with the way out in the error', async () => {
            const fake = new FakePhone({ '': done('', 255, 'Host key verification failed.\r\n') });
            const error = await failure(() => fake.connect().home());
            expect(error instanceof BackupError).toBe(true);
            expect(error?.message.includes('--accept-new-host-key')).toBe(true);
        });

        await it('forgets its own stored key only when asked to, before the first connection', async () => {
            await inDirectory((directory) => {
                const knownHostsDirectory = join(directory, 'known_hosts.d');
                const knownHostsFile = join(knownHostsDirectory, 'fajita');
                const fake = new FakePhone({ 'printf %s "$HOME"': '/home/user' });
                fake.connect(undefined, { knownHostsDirectory }).home();
                expect(mode(knownHostsDirectory)).toBe(0o700);
                const stored = 'phone-bench-fajita ssh-ed25519 OLD\nphone-bench-other ssh-ed25519 KEEP\n';
                writeFileSync(knownHostsFile, stored);
                fake.connect(undefined, { knownHostsDirectory }).home();
                expect(readFileSync(knownHostsFile, 'utf8')).toBe(stored);
                const phone = fake.connect(undefined, { knownHostsDirectory, acceptNewHostKey: true });
                expect(fake.argv.length).toBe(2);
                phone.home();
                expect(readFileSync(knownHostsFile, 'utf8')).toBe('phone-bench-other ssh-ed25519 KEEP\n');
                expect(fake.argv[2]?.includes('HostKeyAlias=phone-bench-fajita')).toBe(true);
                expect(fake.argv[2]?.includes(`UserKnownHostsFile="${knownHostsFile}"`)).toBe(true);
            });
        });

        await it('keeps a new key only when it has the fingerprint a person read, before any command', async () => {
            await inDirectory(async (directory) => {
                const knownHostsDirectory = join(directory, 'known_hosts.d');
                const knownHostsFile = join(knownHostsDirectory, 'fajita');
                const pin = 'phone-bench-fajita ssh-ed25519 AAAAold\n';
                mkdirSync(knownHostsDirectory);
                writeFileSync(knownHostsFile, pin);
                // The probe stores the key the phone shows in the file it names, as ssh with accept-new does.
                const probes: (readonly string[])[] = [];
                const showing = (key: string) => {
                    const fake = new FakePhone({ 'printf %s "$HOME"': '/home/user' });
                    const runner: Runner = (argv, options) => {
                        if (argv.at(-1) === 'true') {
                            probes.push(argv);
                            const named = argv.find((word) => word.startsWith('UserKnownHostsFile='));
                            writeFileSync((named as string).slice(20, -1), `phone-bench-fajita ${key}\n`);
                        }
                        return fake.runner(argv, options);
                    };
                    return { fake, runner };
                };
                const options = {
                    knownHostsDirectory,
                    acceptNewHostKey: true,
                    hostKeyFingerprint: FINGERPRINT,
                    strictHostKey: true,
                };
                const other =
                    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPu5PO5Z8sZQhq3H0m+XWyn9dlpTDvb3Ghnn0qc0SA1s';
                const bad = showing(other);
                const error = await failure(() =>
                    bad.fake.connect(undefined, { ...options, runner: bad.runner }).home(),
                );
                expect(error?.message.includes('nothing was sent')).toBe(true);
                expect(bad.fake.commands).toStrictEqual(['true']);
                expect(readFileSync(knownHostsFile, 'utf8')).toBe(pin);
                // Strict, as for an agent: the error does not name the key the phone shows.
                expect(error?.message.includes('SHA256:')).toBe(false);
                const loose = showing(other);
                const told = await failure(() =>
                    loose.fake
                        .connect(undefined, { ...options, strictHostKey: false, runner: loose.runner })
                        .home(),
                );
                expect(told?.message.includes('ssh-ed25519 SHA256:')).toBe(true);

                const good = showing(KEY);
                good.fake.connect(undefined, { ...options, runner: good.runner }).home();
                expect(good.fake.commands).toStrictEqual(['true', 'printf %s "$HOME"']);
                expect(readFileSync(knownHostsFile, 'utf8')).toBe(`phone-bench-fajita ${KEY}\n`);
                expect(mode(knownHostsFile)).toBe(0o600);
                for (const probe of probes) {
                    expect(probe.includes('StrictHostKeyChecking=accept-new')).toBe(true);
                    expect(probe.includes(`UserKnownHostsFile="${knownHostsFile}"`)).toBe(false);
                }
                expect(good.fake.argv[1]?.includes('StrictHostKeyChecking=yes')).toBe(true);
            });
        });

        await it('trusts no key on first contact when strict, and forgets none without a fingerprint', async () => {
            await inDirectory(async (directory) => {
                const fake = new FakePhone({ 'printf %s "$HOME"': '/home/user' });
                const strict = { knownHostsDirectory: directory, strictHostKey: true };
                fake.connect(undefined, strict).home();
                expect(fake.argv[0]?.includes('StrictHostKeyChecking=yes')).toBe(true);
                const pin = 'phone-bench-fajita ssh-ed25519 AAAAold\n';
                writeFileSync(join(directory, 'fajita'), pin);
                const error = await failure(() =>
                    fake.connect(undefined, { ...strict, acceptNewHostKey: true }).home(),
                );
                expect(error?.message.includes('fingerprint')).toBe(true);
                expect(readFileSync(join(directory, 'fajita'), 'utf8')).toBe(pin);
                expect(fake.argv.length).toBe(1);
            });
        });

        await it('is the layout of the Python prototype, private and covered by the manifest', async () => {
            await inDirectory(async (directory) => {
                const fake = new FakePhone({ ...BASE_ANSWERS, ...COUNTED });
                const target = join(directory, 'snap');
                const record = await takeSnapshot(fake.connect(passwordFile(directory)), target);
                expect(verifyManifest(target)).toStrictEqual([]);
                expect(readdirSync(target).sort()).toStrictEqual(
                    [...SNAPSHOT_FILES, 'MANIFEST.sha256'].sort(),
                );
                expect(mode(target)).toBe(0o700);
                for (const name of readdirSync(target)) expect(mode(join(target, name))).toBe(0o600);
                const snapshot = loadSnapshot(target);
                expect(snapshot.apt.map((pkg) => pkg.name)).toStrictEqual(['bash']);
                expect(snapshot.outside[0]?.source?.repo).toBe('JumpLink/curlew');
                expect(readFileSync(join(target, 'units.txt'), 'utf8')).toBe('curlew-daemon.service\n');
                expect(snapshot.flatpaks[0]?.application).toBe('org.example.App');
                expect(record.counts).toStrictEqual({ keyrings: 1, 'home-files': 7 });
                expect(snapshot.counts).toStrictEqual(record.counts);
                expect([record.apt, record.outside, record.files]).toStrictEqual([1, 1, 7]);
            });
        });

        await it('sends the commands and writes the bytes the Python prototype does', async () => {
            await inDirectory(async (directory) => {
                const fake = new FakePhone({
                    ...BASE_ANSWERS,
                    'printf %s "$HOME"': '/home/my user',
                    'flatpak list': 'system\tflathub\torg.example.Äpp😀\tstable\n',
                    ...COUNTED,
                });
                const target = join(directory, 'snap');
                await takeSnapshot(fake.connect(passwordFile(directory)), target);
                expect(fake.transcript()).toBe(
                    '26f373d29500f8c9caf298afd78f8a8475fce92396d2fba34ac15f3059254fa9',
                );
                const digest = (name: string) => sha256Hex(readFileSync(join(target, name)));
                expect(
                    ['packages.json', 'flatpaks.json', 'units.txt', 'counts.txt'].map(digest),
                ).toStrictEqual([
                    '721a2d8e461bd73bccb0e26dc9abebaf6cc6ae13f63b69cbcff2779fd35222ee',
                    '42f5fbf3a3384de7c4ae73b638a90693b3f19435977c09958161637a876be86a',
                    '5339ebf41013c03b3fe4687c8d110fdc56b9962ebfe158d14cebfe971b702e09',
                    '9551ca281ef204bb9896ae8d7715dbf2cf41159acc6b3a63d5a0e9cb59490813',
                ]);
                const meta = json(join(target, 'snapshot.json'));
                expect(Object.keys(meta)).toStrictEqual(['created', 'home', 'excludes', 'packages']);
                expect(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d{4}$/.test(meta.created)).toBe(true);
            });
        });

        await it('goes into a new directory only, on a disk with room', async () => {
            await inDirectory(async (directory) => {
                const take = (answers: Record<string, string>, target: string) =>
                    failure(() => takeSnapshot(new FakePhone(answers).connect(), target));
                const target = join(directory, 'snap');
                expect((await take(BASE_ANSWERS, directory))?.message.includes('exists')).toBe(true);
                expect((await take(BASE_ANSWERS, join(target, 'deeper'))) instanceof BackupError).toBe(true);
                const huge = { ...BASE_ANSWERS, 'du -sb': `${2 ** 52}\n` };
                expect((await take(huge, target))?.message.includes('does not fit')).toBe(true);
                expect((await take({ ...BASE_ANSWERS, 'du -sb': '' }, target)) instanceof BackupError).toBe(
                    true,
                );
                expect(existsSync(target)).toBe(false);
            });
        });

        await it('names the packages from outside apt that have no source', async () => {
            await inDirectory(async (directory) => {
                const phone = new FakePhone({ ...BASE_ANSWERS, ...COUNTED }).connect(passwordFile(directory));
                const record = await takeSnapshot(phone, join(directory, 'snap'), { sources: {} });
                expect(record.outside_without_source).toStrictEqual(['curlew']);
            });
        });

        await it('shows a change in its manifest', async () => {
            await inDirectory((directory) => {
                writeFileSync(join(directory, 'home.tar'), 'one');
                expect(writeManifest(directory)).toBe(1);
                expect(readFileSync(join(directory, 'MANIFEST.sha256'), 'utf8')).toBe(
                    `${sha256Hex(utf8('one'))}  home.tar\n`,
                );
                expect(verifyManifest(directory)).toStrictEqual([]);
                writeFileSync(join(directory, 'home.tar'), 'two');
                expect(verifyManifest(directory)).toStrictEqual(['home.tar']);
                writeFileSync(join(directory, 'MANIFEST.sha256'), `${'0'.repeat(64)}  ../x\n`);
                expect(verifyManifest(directory)).toStrictEqual(['../x']);
            });
        });
    });

    await describe('a restore', async () => {
        const restore = async (
            directory: string,
            {
                fetch = debsWithSums,
                sources,
                ownSources,
                allowUnverified,
                ...snapshot
            }: Parameters<typeof makeSnapshot>[1] & Partial<RestoreOptions> = {},
            answers: Record<string, string | ProgramResult> = RESTORE_ANSWERS,
        ) => {
            const fake = new FakePhone(answers);
            const phone = fake.connect(passwordFile(directory));
            const path = makeSnapshot(directory, snapshot);
            const report = await restoreSnapshot(phone, path, {
                fetch,
                sources,
                ownSources,
                allowUnverified,
            });
            return { fake, path, report };
        };

        await it('does every step', async () => {
            await inDirectory(async (directory) => {
                const { fake, path, report } = await restore(directory);
                const sent = (...parts: string[]) =>
                    fake.commands.some((command) => parts.every((part) => command.includes(part)));
                expect(sent('--transform', 'atollrestored.keyring')).toBe(true);
                expect(sent('apt-get', 'install', 'vim')).toBe(true);
                expect(sent(`${UPLOADS}/curlew.deb`, 'apt-get')).toBe(true);
                expect(sent(`cat > ${UPLOADS}/curlew.deb`)).toBe(true);
                expect(sent(`sh ${UPLOADS}/system.tar /`)).toBe(true);
                expect(fake.commands.filter((command) => command === `rm -rf ${UPLOADS}`).length).toBe(2);
                expect(fake.commands.some((command) => /(^|[\s'])\/tmp\/phone-bench-/.test(command))).toBe(
                    false,
                );
                expect(sent('flatpak install --system')).toBe(true);
                expect(sent('systemctl --user enable')).toBe(true);
                expect(report.outside).toStrictEqual([
                    { name: 'curlew', version: '1.2.3', status: 'installed', sha256_verified: true },
                ]);
                expect(report.compare.ok).toBe(true);
                expect(report.problems).toStrictEqual([]);
                expect(fake.holds.map((hold) => hold.released)).toStrictEqual([true]);
                expect(mode(join(path, 'counts-restored.txt'))).toBe(0o600);
                expect(verifyManifest(path)).toStrictEqual([]);
            });
        });

        // Python's transcript was a8184f2c…797ee. The uploads now go through a
        // private folder, so it differs on purpose; this pins the new one.
        await it('sends the commands of the Python prototype, but uploads into a private folder', async () => {
            await inDirectory(async (directory) => {
                const answers = { ...RESTORE_ANSWERS, 'printf %s "$HOME"': '/home/my user' };
                const { fake } = await restore(directory, {}, answers);
                expect(fake.transcript([HOST_KEYS_COMMAND])).toBe(
                    'e1aad47221a8602e6b3481ce6aa3d1d834796e0fc6c28e28fec6f40be1fee105',
                );
            });
        });

        await it('trusts the host keys it put back, next to the current one', async () => {
            await inDirectory(async (directory) => {
                const knownHostsFile = join(directory, 'fajita');
                writeFileSync(knownHostsFile, 'phone-bench-fajita ssh-ed25519 AAAAfresh\n');
                const fake = new FakePhone(RESTORE_ANSWERS);
                const phone = fake.connect(passwordFile(directory), { knownHostsDirectory: directory });
                const path = makeSnapshot(directory);
                const report = await restoreSnapshot(phone, path, { fetch: debsOnly });
                expect(report.host_keys_trusted).toBe(1);
                expect(readFileSync(knownHostsFile, 'utf8')).toBe(
                    'phone-bench-fajita ssh-ed25519 AAAAfresh\nphone-bench-fajita ssh-ed25519 AAAArestored\n',
                );
                expect(mode(knownHostsFile)).toBe(0o600);
                const again = await restoreSnapshot(phone, path, { fetch: debsOnly, noVerify: true });
                expect(again.host_keys_trusted).toBe(0);
            });
        });

        await it('uploads nothing when mktemp answers no private folder', async () => {
            for (const answer of ['', '/tmp/phone-bench-system.tar', '/tmp/phone-bench.x;rm', '/home/x']) {
                await inDirectory(async (directory) => {
                    const fake = new FakePhone({ ...RESTORE_ANSWERS, 'mktemp -d': answer });
                    const phone = fake.connect(passwordFile(directory));
                    const path = makeSnapshot(directory);
                    const error = await failure(() => restoreSnapshot(phone, path, { fetch: debsOnly }));
                    expect(error?.message.includes('mktemp')).toBe(true);
                    expect(fake.calls.some((call) => call.options.stdinPath?.endsWith('system.tar'))).toBe(
                        false,
                    );
                });
            }
        });

        await it('installs no deb that no checksum vouches for, unless that is allowed', async () => {
            await inDirectory(async (directory) => {
                const { fake, report } = await restore(directory, { fetch: debsOnly });
                expect(report.outside[0]?.status).toBe('failed');
                expect(report.problems.some((problem) => problem.includes('no SHA-256'))).toBe(true);
                expect(fake.commands.some((command) => command.includes('curlew.deb'))).toBe(false);
            });
            await inDirectory(async (directory) => {
                const { fake, report } = await restore(directory, { fetch: debsOnly, allowUnverified: true });
                expect(report.outside).toStrictEqual([
                    { name: 'curlew', version: '1.2.3', status: 'installed', sha256_verified: false },
                ]);
                expect(report.problems.some((problem) => problem.includes('no checksum vouches'))).toBe(true);
                expect(fake.commands.some((command) => command.includes('curlew.deb'))).toBe(true);
            });
        });

        await it('takes the pin a person passed now over the source the snapshot recorded', async () => {
            const wrongPin = { curlew: { ...KNOWN_SOURCES.curlew, sha256: '1'.repeat(64) } };
            await inDirectory(async (directory) => {
                // The published checksum matches, but the person's pin does not.
                const { fake, report } = await restore(directory, { ownSources: wrongPin });
                expect(report.outside[0]?.status).toBe('failed');
                expect(report.problems.some((problem) => problem.includes('mismatch'))).toBe(true);
                expect(fake.commands.some((command) => command.includes('curlew.deb'))).toBe(false);
            });
            await inDirectory(async (directory) => {
                const recorded = { ...KNOWN_SOURCES.curlew, sha256: '2'.repeat(64) };
                const { fake, report } = await restore(directory, { source: recorded, ownSources: wrongPin });
                expect(report.problems.some((problem) => problem.includes('another sha256'))).toBe(true);
                expect(fake.commands.some((command) => command.includes('curlew.deb'))).toBe(false);
            });
        });

        await it('keeps the recorded pin when the sources map names the package without one', async () => {
            await inDirectory(async (directory) => {
                const recorded = { ...KNOWN_SOURCES.curlew, sha256: '2'.repeat(64) };
                const unpinned = { curlew: { ...KNOWN_SOURCES.curlew } };
                // The published checksum matches the deb, but the recorded pin does not.
                const { fake, report } = await restore(directory, { source: recorded, ownSources: unpinned });
                expect(report.outside[0]?.status).toBe('failed');
                expect(report.problems.some((problem) => problem.includes('mismatch'))).toBe(true);
                expect(fake.commands.some((command) => command.includes('curlew.deb'))).toBe(false);
            });
        });

        await it('neither restarts nor unlocks the keyring', async () => {
            await inDirectory(async (directory) => {
                const { fake } = await restore(directory);
                expect(/gnome-keyring|--unlock/.test(fake.commands.join('\n'))).toBe(false);
            });
        });

        await it('refuses a snapshot its manifest does not vouch for, before it touches the phone', async () => {
            for (const spoil of [
                (path: string) => writeFileSync(join(path, 'home.tar'), 'tampered'),
                // A manifest that was cut short lists nothing wrong.
                (path: string) => writeFileSync(join(path, 'MANIFEST.sha256'), ''),
            ]) {
                await inDirectory(async (directory) => {
                    const path = makeSnapshot(directory);
                    spoil(path);
                    const fake = new FakePhone(RESTORE_ANSWERS);
                    const phone = fake.connect(passwordFile(directory));
                    const error = await failure(() => restoreSnapshot(phone, path, { fetch: debsOnly }));
                    expect(error instanceof BackupError).toBe(true);
                    expect(fake.argv.length).toBe(0);
                    await restoreSnapshot(phone, path, { fetch: debsOnly, noVerify: true });
                    expect(fake.argv.length > 0).toBe(true);
                });
            }
        });

        await it('reports a missing source and short counts', async () => {
            await inDirectory(async (directory) => {
                const { report } = await restore(directory, {
                    source: null,
                    counts: 'keyrings 5\n',
                    sources: {},
                });
                expect([report.ok, report.compare.ok]).toStrictEqual([false, false]);
                expect(report.outside[0]?.status).toBe('no recorded source');
            });
        });

        await it('goes on after a failed download, a failed apt and a failed unit', async () => {
            await inDirectory(async (directory) => {
                const { fake, report } = await restore(
                    directory,
                    {
                        fetch: async (url) => {
                            throw new NotFound(url);
                        },
                    },
                    {
                        'apt-get update': done('', 100, 'no network'),
                        'systemctl --user enable': done('', 1),
                        ...RESTORE_ANSWERS,
                    },
                );
                expect(report.outside[0]?.status).toBe('failed');
                expect(report.units).toStrictEqual({ 'curlew-daemon.service': 'failed' });
                expect(report.problems.some((problem) => problem.includes('no network'))).toBe(true);
                expect(fake.commands.some((command) => command.includes('flatpak install'))).toBe(true);
            });
        });

        await it('leaves no upload behind when a step fails', async () => {
            await inDirectory(async (directory) => {
                const fake = new FakePhone({
                    'restore-system': done('', 1, 'broken'),
                    ...RESTORE_ANSWERS,
                });
                const phone = fake.connect(passwordFile(directory));
                const path = makeSnapshot(directory);
                const error = await failure(() => restoreSnapshot(phone, path, { fetch: debsOnly }));
                expect(error?.message.includes('broken')).toBe(true);
                expect(fake.commands.at(-1)).toBe(`rm -rf ${UPLOADS}`);
                expect(fake.holds[0]?.released).toBe(true);
            });
        });
    });

    await describe('the download of a package', async () => {
        const answer = (status: number, location?: string, body = ''): HttpResponse => ({
            status,
            headers: location === undefined ? {} : { location },
            rawHeaders: [],
            body: utf8(body),
        });
        const server = (answers: Record<string, HttpResponse>) => {
            const asked: HttpRequest[] = [];
            const request = async (request: HttpRequest) => {
                asked.push(request);
                return answers[request.url] ?? answer(404);
            };
            return { asked, fetch: packageDownloader(request) };
        };

        await it('follows https redirects by hand, also relative ones', async () => {
            const { asked, fetch } = server({
                'https://a.example/x.deb': answer(302, 'https://b.example/y/x.deb'),
                'https://b.example/y/x.deb': answer(301, '../z.deb'),
                'https://b.example/z.deb': answer(200, undefined, 'deb'),
            });
            expect(new TextDecoder().decode(await fetch('https://a.example/x.deb'))).toBe('deb');
            expect(asked.every((request) => request.noRedirect === true)).toBe(true);
            expect(asked.length).toBe(3);
        });

        await it('refuses a redirect from https to plain http, and endless ones', async () => {
            const down = server({ 'https://a.example/x.deb': answer(302, 'http://evil.example/x.deb') });
            const error = await failure(() => down.fetch('https://a.example/x.deb'));
            expect(error?.message.includes('not https')).toBe(true);
            expect(down.asked.length).toBe(1);
            const loop = server({ 'https://a.example/x.deb': answer(307, '/x.deb') });
            expect(
                (await failure(() => loop.fetch('https://a.example/x.deb')))?.message.includes('redirects'),
            ).toBe(true);
            const missing = server({});
            expect((await failure(() => missing.fetch('https://a.example/none'))) instanceof NotFound).toBe(
                true,
            );
        });
    });

    await describe('the keyring step', async () => {
        const answers = { 'printf %s "$HOME"': '/home/my user', 'python3 -c': 'copy rewritten\n' };

        await it('sends the passwords on stdin only, in the command of the Python prototype', async () => {
            await inDirectory((directory) => {
                const oldFile = passwordFile(directory, 'oldpw\n', 'old');
                const fake = new FakePhone(answers);
                const record = rekeyKeyring(fake.connect(passwordFile(directory, 'newpw\n')), oldFile);
                const call = fake.calls.at(-1);
                expect(new TextDecoder().decode(call?.options.stdin as Uint8Array)).toBe('oldpw\nnewpw\n');
                expect(/oldpw|newpw|--unlock/.test(JSON.stringify(fake.argv))).toBe(false);
                expect(fake.transcript()).toBe(
                    'a872b7cfb9785cbc43f47fe83a94a6fc69f00ab42e9957067352c471e103f683',
                );
                expect(record.output).toStrictEqual(['copy rewritten']);
            });
        });

        await it('stops without a restored keyring or with a bad password file', async () => {
            await inDirectory(async (directory) => {
                const good = passwordFile(directory);
                const missing = new FakePhone({ 'test -f': done('', 1), ...answers });
                expect(
                    (await failure(() => rekeyKeyring(missing.connect(good), good))) instanceof BackupError,
                ).toBe(true);
                const two = passwordFile(directory, 'a\nb\n', 'two');
                const empty = passwordFile(directory, '\n', 'empty');
                for (const [old, fresh] of [
                    [two, good],
                    [good, empty],
                    [good, undefined],
                ] as const) {
                    const fake = new FakePhone(answers);
                    const error = await failure(() => rekeyKeyring(fake.connect(), old, fresh));
                    expect(error instanceof BackupError).toBe(true);
                    expect(fake.calls.length).toBe(0);
                }
            });
        });
    });

    await describe('the Linux phones the MCP tools may reach', async () => {
        const write = (directory: string, text: string, fileMode = 0o600): string => {
            const path = join(directory, 'linux-phones.json');
            writeFileSync(path, text);
            chmodSync(path, fileMode);
            return path;
        };

        await it('are read by device name, with their host and password files', async () => {
            await inDirectory((directory) => {
                const path = write(
                    directory,
                    JSON.stringify({
                        fajita: {
                            host: 'user@phone.local',
                            sudo_password_file: '/pw',
                            old_password_file: '/old',
                        },
                        other: { host: 'u@o' },
                    }),
                    0o644,
                );
                expect(linuxDevice('fajita', path)).toStrictEqual({
                    host: 'user@phone.local',
                    sudo_password_file: '/pw',
                    old_password_file: '/old',
                });
                expect(linuxDevice('other', path)).toStrictEqual({ host: 'u@o' });
            });
        });

        await it('come only from a file nobody else can change, with well-formed entries', async () => {
            await inDirectory((directory) => {
                const good = JSON.stringify({ fajita: { host: 'u@h' } });
                expect(() => linuxDevice('fajita', join(directory, 'none.json'))).toThrow(/missing/);
                expect(() => linuxDevice('fajita', write(directory, good, 0o664))).toThrow(/nobody else/);
                expect(() => linuxDevice('fajita', write(directory, good, 0o602))).toThrow(/nobody else/);
                const bad = [
                    '{',
                    '{}',
                    '{"fajita": "u@h"}',
                    '{"fajita": {"host": "-oProxyCommand=x"}}',
                    '{"fajita": {"host": "u@h", "sudo_password_file": "relative"}}',
                    '{"constructor": {"host": "u@h"}}',
                    '{"fajita": {"host": "u@h", "host_key_fingerprint": "MD5:x"}}',
                ];
                for (const text of bad) {
                    expect(() => linuxDevice('fajita', write(directory, text))).toThrow();
                }
                expect(() => linuxDevice('constructor', write(directory, '{}'))).toThrow(/not in/);
            });
        });
    });

    await describe('a run of the Linux backup', async () => {
        const host = { host: 'u@h', device: 'fajita' };

        await it('prints a plan in a dry run and touches nothing', async () => {
            await inDirectory(async (directory) => {
                const fake = new FakePhone();
                const requests: LinuxRequest[] = [
                    { ...host, action: 'snapshot', path: join(directory, 'new') },
                    { ...host, action: 'restore', path: makeSnapshot(directory) },
                    { ...host, action: 'keyring', old_password_file: '/x' },
                ];
                for (const request of requests) {
                    const params = linuxParams({ ...request, dry_run: true });
                    const record = await runLinux(params, { runner: fake.runner, holder: fake.holder });
                    expect(record.dry_run && (record.plan?.length ?? 0) > 0).toBe(true);
                }
                expect(fake.argv.length).toBe(0);
            });
        });

        await it("holds the phone's lease while it works", async () => {
            await inDirectory(async (directory) => {
                const fake = new FakePhone({ ...BASE_ANSWERS, ...COUNTED });
                const events: string[] = [];
                const lease: LinuxSeams['lease'] = async (device, purpose, work) => {
                    events.push(`${device}: ${purpose}`, `calls ${fake.argv.length}`);
                    const result = await work();
                    events.push(`released ${fake.holds[0]?.released}`);
                    return result;
                };
                const path = join(directory, 'snap');
                const params = linuxParams({
                    ...host,
                    action: 'snapshot',
                    path,
                    sudo_password_file: passwordFile(directory),
                });
                const seams = {
                    runner: fake.runner,
                    holder: fake.holder,
                    lease,
                    knownHostsDirectory: KNOWN_HOSTS_DIRECTORY,
                };
                const record = await runLinux(params, seams);
                expect(events).toStrictEqual([
                    'fajita: phone-bench linux-snapshot',
                    'calls 0',
                    'released true',
                ]);
                expect([record.action, record.dry_run, record.path]).toStrictEqual(['snapshot', false, path]);
            });
        });

        await it('checks its parameters', async () => {
            const bad: object[] = [
                { ...host, action: 'snapshot', path: 'relative' },
                { ...host, action: 'snapshot' },
                { ...host, action: 'keyring' },
                { ...host, action: 'wipe' },
                { action: 'snapshot', host: 'u@h', path: '/x' },
            ];
            for (const request of bad) expect(() => linuxParams(request as LinuxRequest)).toThrow();
        });

        await it('takes a fingerprint only with accept_new_host_key, and only a well-formed one', async () => {
            const request = { ...host, action: 'restore', path: '/x' } as const;
            const accept = { ...request, accept_new_host_key: true };
            expect(linuxParams({ ...accept, host_key_fingerprint: FINGERPRINT }).host_key_fingerprint).toBe(
                FINGERPRINT,
            );
            expect(() => linuxParams({ ...request, host_key_fingerprint: FINGERPRINT })).toThrow();
            expect(() => linuxParams({ ...accept, host_key_fingerprint: 'SHA256:x' })).toThrow();
        });

        await it('takes the sudo password file from the environment', async () => {
            const previous = GLib.getenv('SUDO_PW_FILE');
            try {
                GLib.setenv('SUDO_PW_FILE', '/env/pw', true);
                const request = { ...host, action: 'snapshot', path: '/x' } as const;
                expect(linuxParams(request).sudo_password_file).toBe('/env/pw');
                expect(linuxParams({ ...request, sudo_password_file: '/own' }).sudo_password_file).toBe(
                    '/own',
                );
            } finally {
                if (previous === null) GLib.unsetenv('SUDO_PW_FILE');
                else GLib.setenv('SUDO_PW_FILE', previous, true);
            }
        });

        await it('is a job sd_job can read, one at a time, that reports how it ended', async () => {
            await inDirectory(async (root) => {
                const jobs = join(root, 'jobs');
                const params = linuxParams({
                    ...host,
                    action: 'snapshot',
                    path: join(root, 'snap'),
                    sudo_password_file: passwordFile(root),
                });
                const self = Number(GLib.file_read_link('/proc/self'));
                const started = (await startLinuxJob(params, jobs, () => self)) as JobRecord;
                expect([started.direction, started.device, started.state]).toStrictEqual([
                    'linux-snapshot',
                    'fajita',
                    'running',
                ]);
                expect((await failure(() => startLinuxJob(params, jobs, () => self))) !== undefined).toBe(
                    true,
                );
                expect(readFileSync(join(jobs, started.job, 'spec.json'), 'utf8').includes('hunter2')).toBe(
                    false,
                );
                const fake = new FakePhone({ ...BASE_ANSWERS, ...COUNTED });
                const seams: LinuxSeams = {
                    runner: fake.runner,
                    holder: fake.holder,
                    lease: async (_device, _purpose, work) => work(),
                    knownHostsDirectory: KNOWN_HOSTS_DIRECTORY,
                };
                await finishJob(join(jobs, started.job), (spec) => linuxWorker(spec, seams));
                const ended = jobStatus(jobs, started.job) as JobRecord & { report: { files: number } };
                expect([ended.state, ended.report.files]).toStrictEqual(['done', 7]);
            });
        });

        await it('restores only with the confirmation its dry run returned, before touching the phone', async () => {
            await inDirectory(async (directory) => {
                const path = makeSnapshot(directory);
                const request = {
                    ...host,
                    action: 'restore',
                    path,
                    sudo_password_file: passwordFile(directory),
                } as const;
                const plan = await runLinux(linuxParams({ ...request, dry_run: true }));
                expect(/^RESTORE fajita [0-9a-f]{12}$/.test(String(plan.confirm))).toBe(true);
                expect(plan.confirm).toBe(restoreConfirmationOf('fajita', path));
                expect(restoreConfirmationOf('other', path) === plan.confirm).toBe(false);
                const fake = new FakePhone(RESTORE_ANSWERS);
                const seams: LinuxSeams = {
                    runner: fake.runner,
                    holder: fake.holder,
                    fetch: debsWithSums,
                    lease: async (_device, _purpose, work) => work(),
                    knownHostsDirectory: KNOWN_HOSTS_DIRECTORY,
                };
                for (const confirm of [
                    undefined,
                    '',
                    'RESTORE fajita',
                    restoreConfirmationOf('other', path),
                ]) {
                    const error = await failure(() => runLinux(linuxParams({ ...request, confirm }), seams));
                    expect(error?.message.includes('not confirmed')).toBe(true);
                    const jobs = join(directory, 'jobs');
                    const refused = await failure(() =>
                        startLinuxJob(linuxParams({ ...request, confirm }), jobs),
                    );
                    expect(refused?.message.includes('not confirmed')).toBe(true);
                    expect(existsSync(jobs)).toBe(false);
                }
                expect(fake.argv.length).toBe(0);
                // Another snapshot in the same place needs another confirmation.
                writeFileSync(join(path, 'units.txt'), 'other.service\n');
                writeManifest(path);
                expect(restoreConfirmationOf('fajita', path) === plan.confirm).toBe(false);
                const done = await runLinux(
                    linuxParams({ ...request, confirm: restoreConfirmationOf('fajita', path) }),
                    seams,
                );
                expect(done.dry_run).toBe(false);
            });
        });

        await it('fails as a job when the restore reports problems', async () => {
            await inDirectory(async (directory) => {
                const fake = new FakePhone(RESTORE_ANSWERS);
                const path = makeSnapshot(directory);
                const params = linuxParams({
                    ...host,
                    action: 'restore',
                    path,
                    sudo_password_file: passwordFile(directory),
                    confirm: restoreConfirmationOf('fajita', path),
                });
                const seams: LinuxSeams = {
                    runner: fake.runner,
                    holder: fake.holder,
                    fetch: debsOnly,
                    lease: async (_device, _purpose, work) => work(),
                    knownHostsDirectory: KNOWN_HOSTS_DIRECTORY,
                };
                expect((await linuxWorker({ worker: 'linux', params }, seams)).state).toBe('failed');
            });
        });
    });
}
