// The Linux shell and what runs over it: the port of test_apple.py's
// LinuxShellTests, ScreenshotTests, KeyTests, KexecTests, ToolsTests and
// ButtonsTests.
//
// No network and no phone: the shell is a fake socket, the HTTP server is a
// fake serve, and the button box is a fake stream.

import { describe, expect, it } from '@gjsify/unit';
import { gzipSync } from 'node:zlib';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AppleDfuError, UsageError, sha256Hex } from '@phone-bench/core';

import {
    deployTools,
    linuxKexec,
    linuxKey,
    linuxScreenshot,
    linuxShell,
    withServeFiles,
} from './apple-linux.js';
import type { PicoStream } from './apple-buttons.js';
import { findPicoPort, picoButtons } from './apple-buttons.js';
import type { ShellRecord, ShellSocket } from './apple-linux.js';
import { runProgram } from './program.js';
import { httpGet } from './http.js';

/** A fake TCP socket: it answers every written line through a handler. */
class FakeSocket implements ShellSocket {
    readonly sent: string[] = [];
    readonly #handlers = new Map<string, ((value: unknown) => void)[]>();
    readonly #answer: (line: string) => string;

    constructor(answer: (line: string) => string) {
        this.#answer = answer;
    }

    on(event: string, listener: (value: never) => void): this {
        const list = this.#handlers.get(event) ?? [];
        list.push(listener as (value: unknown) => void);
        this.#handlers.set(event, list);
        // The shell writes only after 'connect', so a fake connects at once.
        if (event === 'connect') queueMicrotask(() => this.#emit('connect', undefined));
        return this;
    }

    write(data: Uint8Array): boolean {
        const line = new TextDecoder().decode(data);
        this.sent.push(line);
        const reply = this.#answer(line);
        queueMicrotask(() => {
            this.#emit('data', new TextEncoder().encode(reply));
            this.#emit('end', undefined);
        });
        return true;
    }

    destroy(): void {}

    #emit(event: string, value: unknown): void {
        for (const listener of this.#handlers.get(event) ?? []) listener(value);
    }
}

/** A socket whose connection never stands: it closes instead of connecting. */
class RefusedSocket implements ShellSocket {
    readonly sent: string[] = [];
    readonly #handlers = new Map<string, ((value: unknown) => void)[]>();

    on(event: string, listener: (value: never) => void): this {
        const list = this.#handlers.get(event) ?? [];
        list.push(listener as (value: unknown) => void);
        this.#handlers.set(event, list);
        if (event === 'close') queueMicrotask(() => this.#emit('close', undefined));
        return this;
    }

    write(data: Uint8Array): boolean {
        this.sent.push(new TextDecoder().decode(data));
        return true;
    }

    destroy(): void {}

    #emit(event: string, value: unknown): void {
        for (const listener of this.#handlers.get(event) ?? []) listener(value);
    }
}

/** A shell record for the fakes. */
function record(command: string, output: string, status: number | null = 0): ShellRecord {
    return { host: '10.0.0.2', port: 2323, command, output, status };
}

/** Runs a function and returns what it raised. */
async function raised(run: () => Promise<unknown> | unknown): Promise<unknown> {
    try {
        await run();
        return undefined;
    } catch (error) {
        return error;
    }
}

/** A temp directory that is removed afterwards. */
async function withTemp(work: (dir: string) => Promise<void> | void): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'phone-bench-linux-'));
    try {
        await work(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

/** The fake serial stream of the button box. */
class FakePico implements PicoStream {
    #replies: Uint8Array;
    readonly sent: Uint8Array[] = [];
    closed = false;

    constructor(replies = '') {
        this.#replies = new TextEncoder().encode(replies);
    }

    fileno(): number {
        return 0;
    }
    write(data: Uint8Array): number {
        this.sent.push(data);
        return data.length;
    }
    read(max: number): Uint8Array | null {
        if (this.#replies.length === 0) return null;
        const part = this.#replies.subarray(0, max);
        this.#replies = this.#replies.subarray(part.length);
        return part;
    }
    close(): void {
        this.closed = true;
    }
}

export default async () => {
    await describe('the Linux shell', async () => {
        await it('returns the output and the status', async () => {
            const socket = new FakeSocket((line) => {
                const begin = line.split('echo ')[1]?.split(';')[0] ?? '';
                const end = line.split('echo ').at(-1)?.split('$?')[0] ?? '';
                return `${line}hello from the phone\n${begin}\nhello from the phone\n${end}0\n`;
            });
            const result = await linuxShell('echo hi', {
                host: '127.0.0.1',
                port: 1234,
                timeout: 5,
                connect: () => socket,
            });
            expect(result.output).toEqual('hello from the phone\n');
            expect(result.status).toEqual(0);
            expect(result.host).toEqual('127.0.0.1');
            expect(socket.sent[0]).toContain('echo hi');
        });

        await it('works without the shell echoing the line', async () => {
            const socket = new FakeSocket((line) => {
                const begin = line.split('echo ')[1]?.split(';')[0] ?? '';
                const end = line.split('echo ').at(-1)?.split('$?')[0] ?? '';
                return `${begin}\nquiet output\n${end}1\n`;
            });
            const result = await linuxShell('true', { connect: () => socket, timeout: 5 });
            expect(result.output).toEqual('quiet output\n');
            expect(result.status).toEqual(1);
        });

        await it('cuts a runaway output off', async () => {
            const socket = new FakeSocket(() => 'x'.repeat(4 * 1024 * 1024 + 4096));
            const error = await raised(() => linuxShell('yes', { connect: () => socket, timeout: 5 }));
            expect(error instanceof AppleDfuError).toEqual(true);
            expect(String(error)).toContain('exceeded');
        });

        await it('reports an unreachable shell', async () => {
            const error = await raised(() =>
                linuxShell('uname', {
                    host: '127.0.0.1',
                    port: 1,
                    timeout: 2,
                    connect: () => {
                        throw new Error('Connection refused');
                    },
                }),
            );
            expect(String(error)).toContain('cannot reach the Linux shell');
        });

        await it('writes nothing while the connection does not stand', async () => {
            const socket = new RefusedSocket();
            const error = await raised(() =>
                linuxShell('uname', { host: '127.0.0.1', port: 1, timeout: 5, connect: () => socket }),
            );
            expect(String(error)).toContain('cannot reach the Linux shell');
            expect(socket.sent).toStrictEqual([]);
        });
    });

    await describe('the screenshot', async () => {
        const raw = new Uint8Array([10, 20, 30, 255, 10, 20, 30, 255, 10, 20, 30, 255, 10, 20, 30, 255]);
        const capture = Buffer.from(gzipSync(raw)).toString('base64');

        await it('writes the framebuffer as a PNG', async () => {
            await withTemp(async (dir) => {
                const shell = async (command: string): Promise<ShellRecord> =>
                    command.includes('virtual_size')
                        ? record(command, '2,2\n32\n')
                        : record(command, capture);
                const target = join(dir, 'shot.png');
                const result = await linuxScreenshot({ shell, output: target });
                expect([result.width, result.height]).toStrictEqual([2, 2]);
                const png = readFileSync(target);
                expect([...png.subarray(0, 8)]).toStrictEqual([
                    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
                ]);
                const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
                expect([view.getUint32(16), view.getUint32(20), png[24], png[25]]).toStrictEqual([
                    2, 2, 8, 2,
                ]);
            });
        });

        await it('rejects another pixel format', async () => {
            const shell = async (command: string): Promise<ShellRecord> => record(command, '2,2\n16\n');
            const error = await raised(() => linuxScreenshot({ shell }));
            expect(String(error)).toContain('bits per pixel');
        });

        await it('rejects a short capture', async () => {
            const short = Buffer.from(gzipSync(new Uint8Array(8))).toString('base64');
            const shell = async (command: string): Promise<ShellRecord> =>
                command.includes('virtual_size') ? record(command, '2,2\n32\n') : record(command, short);
            const error = await raised(() => linuxScreenshot({ shell }));
            expect(String(error)).toContain('short');
        });

        await it('reads the scanout buffer when a DRM driver owns the panel', async () => {
            await withTemp(async (dir) => {
                const commands: string[] = [];
                const shell = async (command: string): Promise<ShellRecord> => {
                    commands.push(command);
                    if (command.includes('virtual_size')) return record(command, '2,2\n32\n');
                    if (command.includes('/proc/iomem')) {
                        return record(command, '0f700000-0f957fff : simpledrm\nprobe=/tmp/i2c-probe\n');
                    }
                    return record(command, capture);
                };
                const result = await linuxScreenshot({ shell, output: join(dir, 's.png') });
                expect(result.source).toEqual('scanout');
                expect(commands.at(-1)).toContain('/tmp/i2c-probe dump 0xf700000 0x10');
            });
        });

        await it('falls back to the framebuffer in auto', async () => {
            await withTemp(async (dir) => {
                const commands: string[] = [];
                const shell = async (command: string): Promise<ShellRecord> => {
                    commands.push(command);
                    if (command.includes('virtual_size')) return record(command, '2,2\n32\n');
                    if (command.includes('/proc/iomem')) return record(command, '');
                    return record(command, capture);
                };
                const result = await linuxScreenshot({ shell, output: join(dir, 's.png') });
                expect(result.source).toEqual('fb');
                expect(commands.at(-1)).toContain('/dev/fb0');
            });
        });

        await it('refuses a forced scanout without a probe', async () => {
            const shell = async (command: string): Promise<ShellRecord> =>
                command.includes('virtual_size')
                    ? record(command, '2,2\n32\n')
                    : record(command, '0f700000-0f957fff : simpledrm\n');
            const error = await raised(() => linuxScreenshot({ shell, source: 'scanout' }));
            expect(String(error)).toContain('i2c-probe');
        });
    });

    await describe('the keys', async () => {
        await it('presses the keys in order and reports the device', async () => {
            const commands: string[] = [];
            const shell = async (command: string): Promise<ShellRecord> => {
                commands.push(command);
                return record(command, '/dev/input/event0\n');
            };
            const result = await linuxKey(['volup', 'power'], { shell });
            expect(result.device).toEqual('/dev/input/event0');
            const command = commands[0] as string;
            const volup = '\\001\\000\\163\\000\\001\\000\\000\\000';
            const power = '\\001\\000\\164\\000\\001\\000\\000\\000';
            expect(command.indexOf(volup)).toBeLessThan(command.indexOf(power));
            expect(command).toContain('\\001\\000\\164\\000\\000\\000\\000\\000');
            expect(command.split('/proc/bus/input/devices)')[1]).not.toContain('exit');
        });

        await it('refuses an unknown key before touching the phone', async () => {
            const error = await raised(() =>
                linuxKey(['menu'], { shell: async (command) => record(command, '') }),
            );
            expect(error instanceof UsageError).toEqual(true);
        });

        await it('reports a missing device', async () => {
            const error = await raised(() =>
                linuxKey(['home'], { shell: async (command) => record(command, 'no-key-device\n', 1) }),
            );
            expect(String(error)).toContain('gpio-keys');
        });
    });

    await describe('the kexec', async () => {
        const ZIMAGE = new TextEncoder().encode('zImage-bytes'.repeat(10));
        const DTB = new Uint8Array([0xd0, 0x0d, 0xfe, 0xed, ...new TextEncoder().encode('tree')]);
        const NOT_A_TREE = 'not a tree';

        interface PhoneOptions {
            kexec?: boolean;
            corrupt?: string;
            loadStatus?: number;
            rebootsAfter?: number;
        }

        /** The scripted phone shell: it answers like the phone's busybox. */
        function phone(options: PhoneOptions, commands: string[], served: Record<string, Uint8Array>) {
            const state = { jumped: false, polls: 0 };
            return async (command: string): Promise<ShellRecord> => {
                commands.push(command);
                if (command.includes('kexec_loaded')) {
                    const extra = options.kexec === false ? '' : 'kexec=yes\nloader=yes\n';
                    return record(command, `old-id\n#16 old\n${extra}`);
                }
                if (command.includes('wget')) {
                    const name = command.includes('kexec-zImage') ? 'zImage' : 'dtb';
                    const data =
                        options.corrupt === name ? new Uint8Array([1, 2, 3]) : (served[name] as Uint8Array);
                    return record(command, `${sha256Hex(data)}  /tmp/kexec-${name}\n`);
                }
                if (command.includes('--load-only')) {
                    return record(command, 'kexec-boot: loaded\n', options.loadStatus ?? 0);
                }
                if (command.includes('setsid')) {
                    state.jumped = true;
                    return record(command, '');
                }
                if (state.jumped) {
                    state.polls++;
                    if (state.polls <= (options.rebootsAfter ?? 1))
                        throw new AppleDfuError('cannot reach the Linux shell');
                    return record(command, 'new-id\n#17 new\n');
                }
                return record(command, 'old-id\n#16 old\n');
            };
        }

        /** Runs the kexec against the scripted phone and reports everything it saw. */
        async function run(
            options: PhoneOptions,
            dir: string,
            extra: { loadOnly?: boolean; bootTimeout?: number } = {},
        ) {
            const zimage = join(dir, 'zImage');
            const dtb = join(dir, 'n90.dtb');
            writeFileSync(zimage, ZIMAGE);
            writeFileSync(dtb, DTB);
            const commands: string[] = [];
            const served: Record<string, Uint8Array> = {};
            const now = [0];
            const result = await linuxKexec({
                zimage,
                dtb,
                shell: phone(options, commands, served),
                serve: async (files, _address, work) => {
                    Object.assign(served, files);
                    return work('http://10.0.0.1:9999');
                },
                sleep: (seconds) => {
                    now[0] += seconds;
                },
                clock: () => now[0],
                ...extra,
            });
            return { result, served, commands };
        }

        await it('boots the new kernel and reports it', async () => {
            await withTemp(async (dir) => {
                const { result, served, commands } = await run({}, dir);
                expect(result.booted).toEqual(true);
                expect(result.new_version).toEqual('#17 new');
                expect(result.old_version).toEqual('#16 old');
                expect(Object.keys(served)).toStrictEqual(['zImage', 'dtb']);
                const jump = commands.filter((command) => command.includes('setsid'));
                expect(jump.length).toEqual(1);
                expect(jump[0]).toContain('/sbin/kexec-boot /tmp/kexec-zImage /tmp/kexec-dtb');
            });
        });

        await it('parses the jump inside the shell wrapper', async () => {
            await withTemp(async (dir) => {
                const { commands } = await run({}, dir);
                const jump = commands.find((command) => command.includes('setsid')) as string;
                const checked = runProgram(['sh', '-n', '-c', `echo begin; ${jump}; echo end$?`]);
                expect(checked.ok).toEqual(true);
            });
        });

        await it('never jumps with load-only', async () => {
            await withTemp(async (dir) => {
                const { result, commands } = await run({}, dir, { loadOnly: true });
                expect(result.loaded).toEqual(true);
                expect(result.booted).toEqual(false);
                expect(commands.some((command) => command.includes('setsid'))).toEqual(false);
            });
        });

        await it('points a kernel without kexec at DFU', async () => {
            await withTemp(async (dir) => {
                const error = await raised(() => run({ kexec: false }, dir));
                expect(String(error)).toContain('DFU');
            });
        });

        await it('stops before loading on a corrupt upload', async () => {
            await withTemp(async (dir) => {
                const error = await raised(() => run({ corrupt: 'zImage' }, dir));
                expect(String(error)).toContain('zImage on the phone does not match');
            });
        });

        await it('reports a failed load', async () => {
            await withTemp(async (dir) => {
                const error = await raised(() => run({ loadStatus: 1 }, dir));
                expect(String(error)).toContain('kexec_load failed');
            });
        });

        await it('times out without a new boot', async () => {
            await withTemp(async (dir) => {
                const error = await raised(() => run({ rebootsAfter: 10 ** 6 }, dir, { bootTimeout: 10 }));
                expect(String(error)).toContain('no new boot');
            });
        });

        await it('rejects a non-DTB before touching the phone', async () => {
            await withTemp(async (dir) => {
                const commands: string[] = [];
                const zimage = join(dir, 'zImage');
                const dtb = join(dir, 'bad.dtb');
                writeFileSync(zimage, ZIMAGE);
                writeFileSync(dtb, NOT_A_TREE);
                const error = await raised(() =>
                    linuxKexec({
                        zimage,
                        dtb,
                        shell: phone({}, commands, {}),
                        sleep: () => {},
                        clock: () => 0,
                    }),
                );
                expect(String(error)).toContain('not a device tree blob');
                expect(commands).toStrictEqual([]);
            });
        });

        await it('serves files over HTTP', async () => {
            await withServeFiles({ zImage: new TextEncoder().encode('abc') }, '127.0.0.1', async (base) => {
                const response = await httpGet(`${base}/zImage`);
                expect(new TextDecoder().decode(response.body)).toEqual('abc');
                const error = await raised(() => httpGet(`${base}/missing`));
                expect(String(error)).toContain('404');
            });
        });
    });

    await describe('the tools', async () => {
        await it('copies and marks executables', async () => {
            await withTemp(async (dir) => {
                writeFileSync(join(dir, 'n90-touch'), 'ELF-tool');
                writeFileSync(join(dir, 'touch-fw.bin'), 'firmware');
                const commands: string[] = [];
                const served: Record<string, Uint8Array> = {};
                const record_ = await deployTools({
                    sourceDir: dir,
                    shell: async (command) => {
                        commands.push(command);
                        if (command.includes('wget')) {
                            const name = command.split('http://10.0.0.1:9999/')[1]?.split(/\s/)[0] ?? '';
                            return record(
                                command,
                                `${sha256Hex(served[name] as Uint8Array)}  /tmp/${name}\n`,
                            );
                        }
                        return record(command, '');
                    },
                    serve: async (files, _address, work) => {
                        Object.assign(served, files);
                        return work('http://10.0.0.1:9999');
                    },
                });
                expect(record_.files).toStrictEqual(['n90-touch', 'touch-fw.bin']);
                expect(Object.keys(served)).toStrictEqual(['n90-touch', 'touch-fw.bin']);
                expect(commands.filter((command) => command.startsWith('chmod'))).toStrictEqual([
                    'chmod +x /tmp/n90-touch',
                ]);
            });
        });

        await it('copies only the named files', async () => {
            await withTemp(async (dir) => {
                writeFileSync(join(dir, 'touch-fw.bin'), 'firmware');
                const served: Record<string, Uint8Array> = {};
                const result = await deployTools({
                    sourceDir: dir,
                    files: ['touch-fw.bin'],
                    shell: async (command) => {
                        if (command.includes('wget')) {
                            const name = command.split('http://10.0.0.1:9999/')[1]?.split(/\s/)[0] ?? '';
                            return record(
                                command,
                                `${sha256Hex(served[name] as Uint8Array)}  /tmp/${name}\n`,
                            );
                        }
                        return record(command, '');
                    },
                    serve: async (files, _address, work) => {
                        Object.assign(served, files);
                        return work('http://10.0.0.1:9999');
                    },
                });
                expect(result.files).toStrictEqual(['touch-fw.bin']);
                expect(Object.keys(served)).toStrictEqual(['touch-fw.bin']);
            });
        });

        await it('stops on a corrupt file', async () => {
            await withTemp(async (dir) => {
                writeFileSync(join(dir, 'touch-fw.bin'), 'firmware');
                const error = await raised(() =>
                    deployTools({
                        sourceDir: dir,
                        shell: async (command) => record(command, `${'0'.repeat(64)}  /tmp/x\n`),
                        serve: async (_files, _address, work) => work('http://10.0.0.1:9999'),
                    }),
                );
                expect(String(error)).toContain('does not match');
            });
        });

        await it('reports a missing named file and an empty directory', async () => {
            await withTemp(async (dir) => {
                const error = await raised(() => deployTools({ sourceDir: dir, files: ['nope'] }));
                expect(String(error)).toContain('not found in');
                const empty = join(dir, 'empty');
                mkdirSync(empty);
                const second = await raised(() => deployTools({ sourceDir: empty }));
                expect(String(second)).toContain('no bring-up tools');
            });
        });
    });

    await describe('the button box', async () => {
        await it('sends the command and collects the reply', () => {
            const fake = new FakePico('done: the phone should be in DFU\nready\n');
            const result = picoButtons({ commands: ['dfu'], port: '/dev/fake', openSerial: () => fake });
            expect(fake.sent).toStrictEqual([new TextEncoder().encode('dfu\n')]);
            expect(result.commands).toStrictEqual([
                { command: 'dfu', output: ['done: the phone should be in DFU'] },
            ]);
            expect(fake.closed).toEqual(true);
        });

        await it('keeps several commands paired', () => {
            const fake = new FakePico('one\nready\ntwo\nready\n');
            const result = picoButtons({
                commands: ['press home', 'release'],
                port: '/dev/fake',
                openSerial: () => fake,
            });
            expect(result.commands.map((entry) => entry.output)).toStrictEqual([['one'], ['two']]);
            expect(fake.sent).toStrictEqual([
                new TextEncoder().encode('press home\n'),
                new TextEncoder().encode('release\n'),
            ]);
        });

        await it('times out on silence', () => {
            const fake = new FakePico();
            let now = 0;
            let raised: unknown;
            try {
                picoButtons({
                    commands: ['dfu'],
                    port: '/dev/fake',
                    openSerial: () => fake,
                    timeout: 0.05,
                    clock: () => (now += 0.02),
                });
            } catch (error) {
                raised = error;
            }
            expect(String(raised)).toContain('did not answer');
        });

        await it('reports a missing port', () => {
            let raised: unknown;
            try {
                picoButtons({
                    commands: ['status'],
                    port: '/dev/none',
                    openSerial: () => {
                        throw new Error('No such file or directory');
                    },
                });
            } catch (error) {
                raised = error;
            }
            expect(String(raised)).toContain('cannot open the button box');
        });

        await it('defaults to the MicroPython device', async () => {
            await withTemp((dir) => {
                writeFileSync(join(dir, 'usb-MicroPython_Board-if00'), '');
                expect(findPicoPort(dir)).toEqual(join(dir, 'usb-MicroPython_Board-if00'));
            });
        });
    });
};
