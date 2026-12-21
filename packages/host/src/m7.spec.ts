// The HTC One M7 against a fake phone, ported from tools/phone-bench/test_m7.py,
// and the serial console against a pseudo terminal.

import { describe, expect, it } from '@gjsify/unit';
import Gio from 'gi://Gio';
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

import { base64Encode, sha256Hex } from '@phone-bench/core';
import type { M7UsbState } from '@phone-bench/core';

import { readM7UsbState } from './m7/bench.js';
import type { M7Bench } from './m7/bench.js';
import { m7Console } from './m7/console.js';
import { m7FlashBoot } from './m7/fastboot.js';
import { m7Netroot, m7Status } from './m7/netroot.js';
import { keepRecord, m7Pstore } from './m7/pstore.js';
import { m7Restart, waitForState } from './m7/restart.js';
import type { M7Restart } from './m7/restart.js';
import { programPath } from './program.js';
import type { ProgramResult } from './program.js';
import { TtyBusy, openTty, sleepSeconds } from './tty.js';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const at = (state: M7UsbState['state']): M7UsbState => ({
    state,
    usb: '1-7',
    tty: state === 'linux' ? '/dev/ttyACM1' : null,
});

async function inDirectory(fn: (directory: string) => Promise<void> | void): Promise<void> {
    const directory = mkdtempSync(join(tmpdir(), 'phone-bench-m7-'));
    try {
        await fn(directory);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

async function failure(work: () => Promise<unknown> | unknown): Promise<string | undefined> {
    try {
        await work();
    } catch (error) {
        return (error as Error).message;
    }
    return undefined;
}

/** A phone with a shell on its console, a clock that only waiting moves, and a fastboot. */
class FakeM7 {
    readonly typed: string[] = [];
    readonly fastbootCalls: string[] = [];
    readonly leases: string[] = [];
    time = 0;
    busy = 0;
    open = 0;
    serials: Record<string, string> = { M7SERIAL: 'm7_ul', OTHER: 'apollo' };
    states: M7UsbState['state'][];
    private readonly shell: (command: string) => string;
    private incoming: Uint8Array[] = [];

    /** `states` are what the bus shows, one per look; the last one stays. */
    constructor(states: M7UsbState['state'][], shell: (command: string) => string = () => '') {
        this.states = states;
        this.shell = shell;
    }

    readonly bench: M7Bench = {
        usbState: () => at((this.states.length > 1 ? this.states.shift() : this.states[0]) ?? 'absent'),
        openTty: (path) => {
            if (this.busy > 0) {
                this.busy -= 1;
                throw new TtyBusy(`${path} is busy`);
            }
            this.open += 1;
            this.incoming = [utf8('stale prompt # ')];
            return {
                write: async (text) => {
                    this.typed.push(text);
                    this.answer(text);
                },
                read: () => this.incoming.shift() ?? new Uint8Array(0),
                close: () => {
                    this.open -= 1;
                },
            };
        },
        fastboot: (args) => {
            this.fastbootCalls.push(args.join(' '));
            const result = (stdout: string, stderr = ''): ProgramResult => ({
                ok: true,
                status: 0,
                stdout,
                stderr,
            });
            if (args[0] === 'devices') {
                return result(
                    Object.keys(this.serials)
                        .map((serial) => `${serial}\tfastboot\n`)
                        .join(''),
                );
            }
            if (args[2] === 'getvar') return result('', `product: ${this.serials[args[1] as string]}\n`);
            return result('', 'Sending boot\nWriting boot\nFinished.\n');
        },
        now: () => this.time,
        sleep: async (seconds) => {
            this.time += seconds;
        },
        lease: async (device, purpose, work) => {
            this.leases.push(`${device}: ${purpose}`);
            return work();
        },
    };

    /** Echoes the line and runs it, in small pieces as a tty delivers them. */
    private answer(line: string): void {
        const framed = /^echo M7B_"(\w+)"; (.*); echo M7E_"\w+" rc=\$\?\n$/.exec(line);
        if (framed === null) return;
        const [, nonce, command] = framed;
        const output = this.shell(command as string).replaceAll('\n', '\r\n');
        const stream = utf8(`${line.trimEnd()}\r\nM7B_${nonce}\r\n${output}M7E_${nonce} rc=0\r\n# `);
        for (let start = 0; start < stream.length; start += 7) {
            this.incoming.push(stream.slice(start, start + 7));
        }
    }
}

function bootImage(directory: string, cmdline = 'console=ttyGS0'): { path: string; sha256: string } {
    const image = new Uint8Array(2054);
    image.set(utf8('ANDROID!'));
    image.set(utf8(cmdline), 64);
    const path = join(directory, 'boot.img');
    writeFileSync(path, image);
    return { path, sha256: sha256Hex(image) };
}

export default async () => {
    await describe('the M7 on the bus', async () => {
        await it('is found with its console port', async () => {
            await inDirectory((root) => {
                expect(readM7UsbState(join(root, 'none')).state).toBe('absent');
                const add = (name: string, attributes: Record<string, string>) => {
                    mkdirSync(join(root, name));
                    for (const [key, value] of Object.entries({ busnum: '1', devnum: '4', ...attributes })) {
                        writeFileSync(join(root, name, key), `${value}\n`);
                    }
                };
                add('1-2', { idVendor: '0955', idProduct: '7020', manufacturer: 'NVIDIA' });
                add('1-7', {
                    idVendor: '0525',
                    idProduct: 'a4a7',
                    manufacturer: 'Linux 7.1.0 with ci_hdrc_msm',
                    product: 'Gadget Serial v2.4',
                });
                expect(readM7UsbState(root).tty).toBe(null);
                mkdirSync(join(root, '1-7:1.0', 'tty', 'ttyACM1'), { recursive: true });
                expect(readM7UsbState(root)).toStrictEqual({
                    state: 'linux',
                    usb: '1-7',
                    kernel: 'Linux 7.1.0',
                    tty: '/dev/ttyACM1',
                });
            });
        });
    });

    await describe('the console of the M7', async () => {
        await it('runs a command under the lease and returns its output', async () => {
            const phone = new FakeM7(['linux'], (command) => `ran ${command}\n`);
            expect(await m7Console('uname -a', 30, phone.bench)).toStrictEqual({
                tty: '/dev/ttyACM1',
                rc: 0,
                complete: true,
                output: 'ran uname -a\n',
            });
            expect(phone.typed[0]).toBe('\x03');
            expect(phone.leases).toStrictEqual(['m7: phone-bench m7 console']);
            expect(phone.open).toBe(0);
        });

        await it('waits out ModemManager, but not forever', async () => {
            const phone = new FakeM7(['linux']);
            phone.busy = 30;
            expect((await m7Console('true', 30, phone.bench)).complete).toBe(true);
            phone.busy = 1000;
            expect((await failure(() => m7Console('true', 30, phone.bench)))?.includes('ModemManager')).toBe(
                true,
            );
        });

        await it('refuses a second line and a phone that is not in Linux', async () => {
            const phone = new FakeM7(['fastboot']);
            for (const command of ['true\nreboot -f', 'true\rreboot -f']) {
                expect((await failure(() => m7Console(command, 30, phone.bench)))?.includes('one')).toBe(
                    true,
                );
            }
            expect((await failure(() => m7Console('true', 30, phone.bench)))?.includes('fastboot')).toBe(
                true,
            );
            expect(phone.typed.length).toBe(0);
        });
    });

    await describe('a serial console', async () => {
        await it('is raw, passes bytes both ways and does not wait for them', async () => {
            if (programPath('socat') === undefined) return;
            await inDirectory(async (directory) => {
                const path = join(directory, 'tty');
                const peer = Gio.Subprocess.new(
                    ['socat', 'STDIO', `PTY,link=${path}`],
                    Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE,
                );
                try {
                    for (let i = 0; i < 100 && !existsSync(path); i += 1) await sleepSeconds(0.02);
                    const tty = openTty(path);
                    expect(tty.read().length).toBe(0);
                    await tty.write('sent\n');
                    const sent = (peer.get_stdout_pipe() as Gio.InputStream).read_bytes(64, null).toArray();
                    // A cooked terminal would turn the line break into "\r\n".
                    expect(new TextDecoder().decode(sent)).toBe('sent\n');
                    (peer.get_stdin_pipe() as Gio.OutputStream).write_all(utf8('back\r\x03'), null);
                    let got = new Uint8Array(0);
                    for (let i = 0; i < 100 && got.length === 0; i += 1) {
                        await sleepSeconds(0.02);
                        got = Uint8Array.from(tty.read());
                    }
                    expect(new TextDecoder().decode(got)).toBe('back\r\x03');
                    tty.close();
                } finally {
                    peer.force_exit();
                    peer.wait(null);
                }
            });
        });

        await it('names a port that is missing or no terminal', async () => {
            await inDirectory(async (directory) => {
                const file = join(directory, 'file');
                writeFileSync(file, '');
                expect(
                    (await failure(() => openTty(join(directory, 'none'))))?.includes('No such file'),
                ).toBe(true);
                expect((await failure(() => openTty(file)))?.includes('cannot set up')).toBe(true);
            });
        });
    });

    await describe('the pstore of the M7', async () => {
        const record = utf8('<0>[  244.1] Kernel panic - not syncing: hung_task: blocked tasks\nCPU: 0\n');

        await it('keeps a record only when both hashes agree', async () => {
            await inDirectory((directory) => {
                const path = join(directory, 'dmesg-ramoops-0');
                expect(() => keepRecord(directory, 'dmesg-ramoops-0', record, '0'.repeat(64))).toThrow();
                expect(existsSync(path)).toBe(false);
                const kept = keepRecord(directory, 'dmesg-ramoops-0', record, sha256Hex(record));
                expect(kept.panic).toBe('Kernel panic - not syncing: hung_task: blocked tasks');
                expect(Array.from(readFileSync(path))).toStrictEqual(Array.from(record));
                expect(statSync(path).mode & 0o777).toBe(0o600);
            });
        });

        await it('is copied over the console into a new directory', async () => {
            await inDirectory(async (directory) => {
                const remote = '/sys/fs/pstore/dmesg-ramoops-0';
                const encoded = base64Encode(record).replace(/(.{76})/g, '$1\n');
                const phone = new FakeM7(['linux'], (command) => {
                    if (command === `sha256sum ${remote}`) return `${sha256Hex(record)}  ${remote}\n`;
                    if (command === `base64 ${remote}`) return `${encoded}\n`;
                    return `M7_PSTORE_DIR=/sys/fs/pstore\n${remote}\n`;
                });
                const target = join(directory, 'deep', 'records');
                const result = (await m7Pstore(target, phone.bench)) as { files: { bytes: number }[] };
                expect(result.files.map((file) => file.bytes)).toStrictEqual([record.length]);
                expect(readdirSync(target)).toStrictEqual(['dmesg-ramoops-0']);
                expect(phone.leases.length).toBe(1);
            });
        });

        await it('refuses a relative or used directory before it touches the phone', async () => {
            await inDirectory(async (directory) => {
                writeFileSync(join(directory, 'old'), 'x');
                const phone = new FakeM7(['linux']);
                for (const target of ['relative/dir', directory, join(directory, 'old')]) {
                    expect((await failure(() => m7Pstore(target, phone.bench))) !== undefined).toBe(true);
                }
                expect([phone.leases.length, phone.typed.length]).toStrictEqual([0, 0]);
            });
        });
    });

    await describe('flashing the boot partition', async () => {
        await it('checks the hash first, and only that in a dry run', async () => {
            await inDirectory(async (directory) => {
                const { path, sha256 } = bootImage(directory);
                const phone = new FakeM7(['fastboot']);
                const flash = (file: string, hash: string, dry = false) =>
                    m7FlashBoot(file, hash, dry, phone.bench);
                expect((await failure(() => flash(path, '0'.repeat(64))))?.includes(sha256)).toBe(true);
                expect((await failure(() => flash('boot.img', sha256))) !== undefined).toBe(true);
                const plan = (await flash(path, sha256, true)) as { dry_run: boolean };
                expect(plan.dry_run).toBe(true);
                expect([phone.fastbootCalls.length, phone.leases.length]).toStrictEqual([0, 0]);
            });
        });

        await it('writes boot on the one m7_ul and nothing else', async () => {
            await inDirectory(async (directory) => {
                const { path, sha256 } = bootImage(directory);
                const phone = new FakeM7(['fastboot']);
                const record = (await m7FlashBoot(path, sha256, false, phone.bench)) as { output: string[] };
                expect(record.output).toStrictEqual(['Writing boot', 'Finished.']);
                expect(
                    phone.fastbootCalls.filter((call) => !/^devices$|getvar product$/.test(call)),
                ).toStrictEqual([`-s M7SERIAL flash boot ${path}`]);
                expect(phone.leases).toStrictEqual(['m7: phone-bench m7 flash_boot boot.img']);
            });
        });

        await it('refuses a phone that is not in fastboot, no M7 and two of them', async () => {
            await inDirectory(async (directory) => {
                const { path, sha256 } = bootImage(directory);
                const linux = new FakeM7(['linux']);
                const none = new FakeM7(['fastboot']);
                none.serials = { OTHER: 'apollo' };
                const two = new FakeM7(['fastboot']);
                two.serials = { ONE: 'm7_ul', TWO: 'm7_ul' };
                for (const phone of [linux, none, two]) {
                    const error = await failure(() => m7FlashBoot(path, sha256, false, phone.bench));
                    expect(error !== undefined).toBe(true);
                    expect(phone.fastbootCalls.some((call) => call.includes('flash'))).toBe(false);
                }
            });
        });
    });

    await describe('following the USB state', async () => {
        await it('records the changes until the wanted state', async () => {
            const { bench } = new FakeM7(['linux', 'linux', 'absent']);
            const result = await waitForState(['absent'], 10, bench);
            expect(result.reached).toBe('absent');
            expect(result.changes).toStrictEqual([
                { at_s: 0, state: 'linux' },
                { at_s: 2, state: 'absent' },
            ]);
        });

        await it('reports none after the timeout', async () => {
            const result = await waitForState(['linux'], 3, new FakeM7(['fastboot']).bench);
            expect([result.reached, result.after_s]).toStrictEqual([null, 3]);
        });
    });

    await describe('restarting the M7', async () => {
        await it('crashes Linux and waits for it to come back', async () => {
            const phone = new FakeM7(['linux', 'linux', 'absent', 'absent', 'linux']);
            const result = await m7Restart('crash', 120, phone.bench);
            expect([result.how, result.reached]).toStrictEqual(['crash', 'linux']);
            expect(phone.typed).toStrictEqual(['\x03', 'sync &\n', 'echo c > /proc/sysrq-trigger\n']);
            expect(phone.open).toBe(0);
        });

        await it('ends in fastboot after a bootloader restart', async () => {
            const phone = new FakeM7(['linux', 'absent', 'absent', 'fastboot']);
            expect((await m7Restart('bootloader', 150, phone.bench)).reached).toBe('fastboot');
            expect(phone.typed[1]?.startsWith('busybox devmem')).toBe(true);
        });

        await it('reboots from fastboot and says where that ended', async () => {
            const phone = new FakeM7(['fastboot', 'absent', 'qdl']);
            expect((await m7Restart('fastboot_reboot', 120, phone.bench)).reached).toBe('qdl');
            expect(phone.fastbootCalls.at(-1)).toBe('-s M7SERIAL reboot');
        });

        await it('fails when the phone does not go down, and for an unknown way', async () => {
            const phone = new FakeM7(['linux']);
            expect((await failure(() => m7Restart('crash', 120, phone.bench)))?.includes('go down')).toBe(
                true,
            );
            const unknown = 'reboot' as M7Restart;
            expect((await failure(() => m7Restart(unknown, 120, phone.bench)))?.includes('unknown')).toBe(
                true,
            );
        });
    });

    await describe('the network root of the M7', async () => {
        const withRepo = async (repo: string | null, fn: () => Promise<void> | void) => {
            const previous = GLib.getenv('M7_REPO');
            const set = (value: string | null) =>
                value === null ? GLib.unsetenv('M7_REPO') : GLib.setenv('M7_REPO', value, true);
            set(repo);
            try {
                await fn();
            } finally {
                set(previous);
            }
        };

        await it('needs M7_REPO and says so, also in the status', async () => {
            await withRepo(null, async () => {
                expect((await failure(() => m7Netroot('start')))?.includes('M7_REPO is not set')).toBe(true);
                const status = m7Status(() => at('absent'));
                expect(String(status.netroot).startsWith('unknown: M7_REPO')).toBe(true);
                expect(status.state).toBe('absent');
            });
            await withRepo('/nowhere', async () => {
                expect((await failure(() => m7Netroot('stop')))?.includes('is missing')).toBe(true);
            });
        });

        await it('runs the export script and keeps its last lines', async () => {
            await inDirectory(async (repo) => {
                const directory = join(repo, 'tools/m7/netroot');
                mkdirSync(directory, { recursive: true });
                const script = join(directory, 'export.sh');
                writeFileSync(script, '#!/bin/sh\nseq 1 9\necho "$1" >&2\n[ "$1" = start ]\n');
                chmodSync(script, 0o755);
                await withRepo(repo, async () => {
                    expect(m7Netroot('start').output).toStrictEqual(['5', '6', '7', '8', '9', 'start']);
                    // `status` answers with its exit code; for the others it is a failure.
                    expect(m7Netroot('status').rc).toBe(1);
                    expect((await failure(() => m7Netroot('stop')))?.endsWith('9\nstop')).toBe(true);
                });
            });
        });
    });
};
