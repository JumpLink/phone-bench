// sys-botbase and Sphaira's bench channel against servers on localhost. The
// cases are those of test_switch_remote.py and test_switch_bench.py.

import { describe, expect, it } from '@gjsify/unit';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { BenchChannelError, BenchReplyError, SwitchRemoteError, benchMac, hex } from '@phone-bench/core';

import { cacheDir } from './private-files.js';
import {
    BenchChannel,
    benchChannelStatus,
    benchExport,
    benchInstall,
    benchMtp,
    benchReboot,
    benchTitles,
} from './switch-link/bench-channel.js';
import type { BenchOptions, JobControl } from './switch-link/bench-channel.js';
import { benchKeyPath, createBenchKey, loadBenchKey } from './switch-link/bench-key.js';
import {
    benchPort,
    consoleConfigPath,
    resolveHost,
    saveHost,
    savedHost,
    validateHost,
} from './switch-link/console-address.js';
import { FakeServer, caught, closedPort, inHome } from './switch-link/fake-server.spec.js';
import { SwitchRemote, switchInput, switchRemoteStatus, switchScreenshot } from './switch-link/remote.js';
import { KEEP_SCREENS, pruneScreens, saveScreen } from './switch-link/screens.js';

const LOCAL = '127.0.0.1';
// Start of image, a frame header for 1280x720 with one component, end of image.
const JPEG = 'FFD8FFC0000B0802D0050001011100FFD9';

/** sys-botbase's side: canned answers for the queries, silence for input. */
async function withBotbase(
    work: (server: FakeServer, remote: SwitchRemote) => Promise<void>,
    screen = JPEG,
): Promise<void> {
    const answers: Record<string, string> = {
        getVersion: '2.5\n',
        charge: '87\n',
        getTitleID: '0100000000001000\n',
        pixelPeek: `${screen}\n`,
    };
    const server = new FakeServer((line) => answers[line]);
    try {
        await work(server, new SwitchRemote(LOCAL, { port: server.port, timeoutMs: 5000 }));
    } finally {
        server.close();
    }
}

const KEY = Uint8Array.from({ length: 32 }, (_value, i) => i);
const NONCE = '0123456789abcdef'.repeat(2);
const GREETING = `SPHAIRA-BENCH 1 ${NONCE}\n`;

/** The console's side of the bench channel: greeting, AUTH check, scripted answers. */
async function withBench(
    work: (open: (options?: BenchOptions) => BenchChannel, lines: () => string[]) => Promise<void>,
    replies: Record<string, string> = {},
    { greeting = GREETING, key = KEY }: { greeting?: string; key?: Uint8Array } = {},
): Promise<void> {
    const server = new FakeServer((line) => {
        const [word = ''] = line.split(' ');
        if (word === 'AUTH')
            return line === `AUTH ${benchMac(key, NONCE)}` ? 'OK {}\n' : 'ERR {"error":"auth"}\n';
        return word === 'QUIT' ? { close: true } : (replies[word] ?? 'OK {}\n');
    }, greeting);
    const open = (options: BenchOptions = {}) =>
        new BenchChannel(LOCAL, { key: KEY, port: server.port, timeoutMs: 2000, ...options });
    try {
        await work(open, () => server.lines.filter((line) => !line.startsWith('AUTH ')));
    } finally {
        server.close();
    }
}

export default async () => {
    await describe("the console's address", async () => {
        await it('is an IP address or a host name', async () => {
            expect(validateHost(' 192.0.2.7 ')).toBe('192.0.2.7');
            expect(validateHost('2001:db8:0::1')).toBe('2001:db8::1');
            expect(validateHost('switch.local')).toBe('switch.local');
            const bad = [
                '',
                '999.1.1.1',
                'a b',
                'host;peek',
                '-x.local',
                'a..b',
                'x'.repeat(300),
                'h\r\nx',
                'a\n.b',
            ];
            for (const host of bad) {
                expect((await caught(() => validateHost(host))) instanceof SwitchRemoteError).toBe(true);
            }
        });

        await it('is kept after a connection and then reused', async () => {
            await inHome(async (home) => {
                expect((await caught(() => resolveHost())).message).toMatch(/pass host once/);
                await withBotbase(async (server) => {
                    const remote = SwitchRemote.open(LOCAL, { port: server.port });
                    expect(existsSync(consoleConfigPath())).toBe(false);
                    await remote.query('getVersion');
                    remote.close();
                });
                expect(consoleConfigPath()).toBe(join(home, 'config/phone-bench/switch-remote.json'));
                expect(resolveHost()).toStrictEqual({ host: LOCAL, given: false });
                expect(resolveHost('::1')).toStrictEqual({ host: '::1', given: true });
            });
        });

        await it('is not kept when it is wrong or refuses, and a broken file is ignored', async () => {
            await inHome(async () => {
                expect(
                    (await caught(() => SwitchRemote.open('not a host'))) instanceof SwitchRemoteError,
                ).toBe(true);
                const remote = SwitchRemote.open(LOCAL, { port: closedPort() });
                const error = await caught(() => remote.query('getVersion'));
                expect(error.message).toMatch(/refused.*sys-botbase.*Atmosphère/);
                expect(existsSync(consoleConfigPath())).toBe(false);
                mkdirSync(dirname(consoleConfigPath()), { recursive: true });
                for (const text of ['{"host": "a b; peek"}', '[', 'null', '3']) {
                    writeFileSync(consoleConfigPath(), text);
                    expect(savedHost()).toBe(undefined);
                }
            });
        });

        await it("keeps the bench channel's port when a new address is saved", async () => {
            await inHome(() => {
                expect(benchPort()).toBe(6100);
                mkdirSync(dirname(consoleConfigPath()), { recursive: true });
                writeFileSync(consoleConfigPath(), '{"host": "127.0.0.1", "bench_port": 6200}');
                saveHost('192.0.2.7');
                expect([savedHost(), benchPort()]).toStrictEqual(['192.0.2.7', 6200]);
                writeFileSync(consoleConfigPath(), '{"bench_port": 70000}');
                expect(benchPort()).toBe(6100);
            });
        });
    });

    await describe('sys-botbase', async () => {
        await it('gets lines that end in CRLF, and input waits for no answer', async () => {
            await withBotbase(async (server, remote) => {
                for (const line of ['click A', 'touch 5 6', 'detachController']) await remote.command(line);
                expect(await server.received(3)).toStrictEqual([
                    'click A\r\n',
                    'touch 5 6\r\n',
                    'detachController\r\n',
                ]);
                remote.close();
            });
        });

        await it('answers the status', async () => {
            await withBotbase(async (server, remote) => {
                expect(await switchRemoteStatus(remote)).toStrictEqual({
                    host: LOCAL,
                    port: server.port,
                    version: '2.5',
                    charge: '87',
                    title_id: '0100000000001000',
                });
                expect(server.lines).toStrictEqual(['getVersion', 'charge', 'getTitleID']);
                expect(remote.connected).toBe(false);
            });
        });

        await it('reports what was pressed, and waits on the host', async () => {
            await withBotbase(async (server, remote) => {
                const slept: number[] = [];
                const args = { click: ['DDOWN', 'A'], wait_ms: 50 };
                const result = await switchInput(
                    args,
                    () => remote,
                    async (ms) => void slept.push(ms),
                );
                expect(result.sent).toStrictEqual(['click DDOWN', 'wait 50 ms', 'click A']);
                expect(slept).toStrictEqual([50]);
                expect(await server.received(2)).toStrictEqual(['click DDOWN\r\n', 'click A\r\n']);
            });
        });

        await it('makes no connection for a refused line or a wrong button', async () => {
            await withBotbase(async (server, remote) => {
                for (const line of ['peek 0x1 4', 'pixelPeek\r\npeek 0 1', '']) {
                    expect((await caught(() => remote.command(line))) instanceof SwitchRemoteError).toBe(
                        true,
                    );
                    expect((await caught(() => remote.query(line))) instanceof SwitchRemoteError).toBe(true);
                }
                let opened = false;
                await caught(() => switchInput({ click: ['peek'] }, () => ((opened = true), remote)));
                expect([opened, remote.connected, server.raw.length]).toStrictEqual([false, false, 0]);
            });
        });

        await it('says when an answer is too long or does not come', async () => {
            await withBotbase(async (_server, remote) => {
                expect((await caught(() => remote.query('pixelPeek', 64))).message).toMatch(/longer than 64/);
                expect(remote.connected).toBe(false);
            }, 'AB'.repeat(100));
            const silent = new FakeServer(() => undefined);
            const remote = new SwitchRemote(LOCAL, { port: silent.port, timeoutMs: 100 });
            expect((await caught(() => remote.query('getVersion'))).message).toMatch(
                /no answer to getVersion/,
            );
            silent.close();
            const rude = new FakeServer(() => ({ close: true }));
            const second = new SwitchRemote(LOCAL, { port: rude.port });
            expect((await caught(() => second.query('getVersion'))).message).toMatch(/closed the connection/);
            rude.close();
        });

        await it('gives a screenshot of full size, saved in the cache', async () => {
            // The largest answer the console can send: the whole capture buffer.
            const padded = JPEG + '00'.repeat(0x7d000 - JPEG.length / 2);
            await inHome(() =>
                withBotbase(async (_server, remote) => {
                    const record = await switchScreenshot(remote);
                    expect(dirname(record.path)).toBe(join(cacheDir(), 'screens'));
                    expect(hex(readFileSync(record.path)).toUpperCase()).toBe(JPEG);
                    expect([record.bytes, record.width, record.height]).toStrictEqual([17, 1280, 720]);
                }, padded),
            );
        });

        await it('saves nothing when the capture failed', async () => {
            await inHome(async (home) => {
                for (const screen of ['', 'ZZ', '00112233', 'FFD8FFC0', 'capssc, 1204: 0x668ce']) {
                    await withBotbase(async (_server, remote) => {
                        const error = await caught(() => switchScreenshot(remote, join(home, 'none')));
                        expect(error.message).toMatch(/screen capture failed on the console/);
                    }, screen);
                }
                expect(existsSync(join(home, 'none'))).toBe(false);
            });
        });

        await it('keeps only the newest pictures', async () => {
            await inHome((home) => {
                for (let i = 0; i < 25; i += 1) {
                    writeFileSync(join(home, `20261209-120000-${String(i).padStart(6, '0')}.jpg`), 'x');
                }
                writeFileSync(join(home, 'notes.txt'), 'keep');
                pruneScreens(home);
                const names = readdirSync(home).sort();
                expect(names.length).toBe(KEEP_SCREENS + 1);
                expect([names[0], names[names.length - 1]]).toStrictEqual([
                    '20261209-120000-000005.jpg',
                    'notes.txt',
                ]);
                for (let i = 0; i < 5; i += 1) saveScreen(Uint8Array.of(1), join(home, 'few'), 3);
                expect(readdirSync(join(home, 'few')).length).toBe(3);
            });
        });
    });

    await describe('the bench key', async () => {
        await it('is created once, private, and replaced only by force', async () => {
            await inHome((home) => {
                const first = createBenchKey();
                expect(first).toStrictEqual({
                    path: join(home, 'config/phone-bench/switch-bench.key'),
                    created: true,
                });
                const text = readFileSync(first.path, 'utf8');
                expect(text).toMatch(/^[0-9a-f]{64}\n$/);
                expect(statSync(first.path).mode & 0o777).toBe(0o600);
                expect(createBenchKey().created).toBe(false);
                expect(readFileSync(first.path, 'utf8')).toBe(text);
                expect(createBenchKey(true).created).toBe(true);
                expect(readFileSync(first.path, 'utf8') === text).toBe(false);
                expect(statSync(first.path).mode & 0o777).toBe(0o600);
                expect(`${hex(loadBenchKey())}\n`).toBe(readFileSync(first.path, 'utf8'));
            });
        });

        await it('is refused when others can read it, and never quoted', async () => {
            await inHome(async () => {
                expect((await caught(() => loadBenchKey())).message).toMatch(/no bench key/);
                createBenchKey();
                chmodSync(benchKeyPath(), 0o640);
                expect((await caught(() => loadBenchKey())).message).toMatch(/readable by others/);
                chmodSync(benchKeyPath(), 0o600);
                writeFileSync(benchKeyPath(), 'abcdef0123\n');
                const { message } = await caught(() => loadBenchKey());
                expect(message).toMatch(/64 hex/);
                expect(message.includes('abcdef0123')).toBe(false);
                const directory = await caught(() => loadBenchKey(dirname(benchKeyPath())));
                expect(directory.message).toMatch(/not a regular file/);
            });
        });
    });

    await describe('the bench channel', async () => {
        await it('authenticates and calls', async () => {
            await withBench(
                async (open, lines) => {
                    const bench = open();
                    expect(await bench.call('PING')).toStrictEqual({ bench: 1, version: 'x' });
                    bench.close();
                    expect(lines()).toStrictEqual(['PING']);
                },
                { PING: 'OK {"bench":1,"version":"x"}\n' },
            );
        });

        await it('says why there is no session, without a trace of the key', async () => {
            const cases: [RegExp, { greeting?: string; key?: Uint8Array }][] = [
                [/authentication failed/, { key: new Uint8Array(32) }],
                [/not a Sphaira bench channel/, { greeting: 'HELLO\n' }],
                [/not a Sphaira bench channel/, { greeting: 'SPHAIRA-BENCH 1 ABC\n' }],
                // What bench.cpp sends to a second client, instead of a greeting.
                [/serves another bench client/, { greeting: 'ERR {"error":"busy"}\n' }],
                [/no answer from/, { greeting: '' }],
            ];
            for (const [reason, console] of cases) {
                await withBench(
                    async (open) => {
                        const { message } = await caught(() => open({ timeoutMs: 200 }).connect());
                        expect(message).toMatch(reason);
                        expect(message.includes(hex(KEY)) || message.includes(benchMac(KEY, NONCE))).toBe(
                            false,
                        );
                    },
                    {},
                    console,
                );
            }
            const nobody = new BenchChannel(LOCAL, { key: KEY, port: closedPort() });
            expect((await caught(() => nobody.connect())).message).toMatch(/refused.*Bench build/);
        });

        await it('tells a refusal from a broken answer', async () => {
            await withBench(
                async (open, lines) => {
                    const bench = open();
                    const refused = await caught(() => bench.call('EXPORT', '0100000000010000', 'all'));
                    expect(refused instanceof BenchReplyError).toBe(true);
                    expect((refused as BenchReplyError).result).toBe(5);
                    // The session goes on after a refusal.
                    await bench.call('MTP', 'on');
                    expect(lines().length).toBe(2);
                    expect((await caught(() => bench.call('PING'))).message).toMatch(/longer than 4096/);
                    expect((await caught(() => bench.call('STATUS'))).message).toMatch(/malformed/);
                    expect((await caught(() => bench.call('QUIT'))).message).toMatch(/closed the connection/);
                    bench.close();
                },
                {
                    EXPORT: 'ERR {"error":"busy","result":5}\n',
                    PING: `OK ${'a'.repeat(5000)}\n`,
                    STATUS: 'OK nonsense\n',
                },
            );
        });

        await it('reads the status with two calls', async () => {
            await withBench(async (open, lines) => {
                const record = await benchChannelStatus(open);
                expect([record.host, record.status]).toStrictEqual([LOCAL, {}]);
                expect(lines()).toStrictEqual(['PING', 'STATUS']);
            });
        });

        await it('lists titles beyond 4096 bytes, with names in UTF-8', async () => {
            const titles = Array.from({ length: 200 }, (_value, i) => ({
                id: String(i).padStart(16, '0'),
                name: i === 7 ? 'Pokémon ゼルダ' : 'Some Game',
            }));
            await withBench(
                async (open) => {
                    const all = await benchTitles(open);
                    expect([all.total, all.count]).toStrictEqual([200, 200]);
                    const found = await benchTitles(open, ' POKÉ ');
                    expect([found.total, found.titles]).toStrictEqual([200, [titles[7]]]);
                },
                { TITLES: `OK ${JSON.stringify({ titles })}\n` },
            );
            await withBench(async (open) => {
                expect((await caught(() => benchTitles(open))).message).toMatch(/no titles list/);
            });
        });

        await it('switches MTP and reboots into the payload', async () => {
            await withBench(async (open, lines) => {
                await benchMtp(open, true);
                await benchMtp(open, false);
                await benchReboot(open);
                expect(lines()).toStrictEqual(['MTP on', 'MTP off', 'REBOOT payload']);
            });
        });
    });

    await describe('an export or install over the bench channel', async () => {
        /** Jobs that only write down when they were asked. */
        function fakeJobs(lines: () => string[], busy = false) {
            const seen: string[] = [];
            const jobs: JobControl = {
                start: (kind, args, options) => {
                    const dry = options?.dryRun === true ? 'plan ' : '';
                    seen.push(`${dry}${kind} ${JSON.stringify(args)} after ${lines().length}`);
                    return { job: 'j1', pid: 4242 };
                },
                stop: (pid) => void seen.push(`stop ${String(pid)}`),
                busy: () => busy,
            };
            return { jobs, seen };
        }
        const request = { titleId: '0100000000010000', what: 'application', folder: '/tmp', waitSeconds: 30 };

        await it('starts the export job before the console begins', async () => {
            await withBench(
                async (open, lines) => {
                    const { jobs, seen } = fakeJobs(lines);
                    expect(await benchExport(open, request, jobs)).toStrictEqual({
                        job: 'j1',
                        console: { started: true, files: 1 },
                    });
                    expect(seen).toStrictEqual(['export {"folder":"/tmp"} after 0']);
                    expect(lines()).toStrictEqual(['EXPORT 0100000000010000 application']);
                },
                { EXPORT: 'OK {"started":true,"files":1}\n' },
            );
        });

        await it('stops the job when the console refuses or cannot be asked', async () => {
            await withBench(
                async (open, lines) => {
                    const { jobs, seen } = fakeJobs(lines);
                    const error = await caught(() => benchExport(open, request, jobs));
                    expect(error instanceof BenchReplyError).toBe(true);
                    expect(seen[1]).toBe('stop 4242');
                    const noKey = (): BenchChannel => {
                        throw new BenchChannelError('no bench key');
                    };
                    expect((await caught(() => benchExport(noKey, request, jobs))).message).toBe(
                        'no bench key',
                    );
                    expect(seen[3]).toBe('stop 4242');
                },
                { EXPORT: 'ERR {"error":"unknown_title"}\n' },
            );
        });

        await it('starts nothing for a bad title id', async () => {
            await withBench(async (open, lines) => {
                const { jobs, seen } = fakeJobs(lines);
                const error = await caught(() => benchExport(open, { ...request, titleId: 'nope' }, jobs));
                expect(error instanceof BenchChannelError).toBe(true);
                expect([seen, lines()]).toStrictEqual([[], []]);
            });
        });

        await it('opens the install screen before the job, after a check of the paths', async () => {
            await withBench(async (open, lines) => {
                const { jobs, seen } = fakeJobs(lines);
                await benchInstall(open, { paths: ['/tmp/a.nsp'] }, jobs);
                expect(seen).toStrictEqual([
                    'plan install {"paths":["/tmp/a.nsp"]} after 0',
                    'install {"paths":["/tmp/a.nsp"]} after 1',
                ]);
                expect(lines()).toStrictEqual(['INSTALL usb']);
            });
        });

        await it('leaves the install screen closed while another job runs', async () => {
            await withBench(async (open, lines) => {
                const { jobs } = fakeJobs(lines, true);
                const error = await caught(() => benchInstall(open, { paths: ['/tmp/a.nsp'] }, jobs));
                expect(error.message).toMatch(/still running/);
                expect(lines()).toStrictEqual([]);
            });
        });
    });
};
