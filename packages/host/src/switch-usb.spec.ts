// Sphaira's USB jobs on real files, and the consoles in a fake sysfs. The cases
// are those of test_sphaira_usb.py and test_bench_control.py that touch the machine.

import { describe, expect, it } from '@gjsify/unit';
import GLib from 'gi://GLib';
import {
    closeSync,
    existsSync,
    mkdirSync,
    openSync,
    readFileSync,
    readdirSync,
    statSync,
    symlinkSync,
    writeFileSync,
    writeSync,
} from 'node:fs';
import { basename, join } from 'node:path';

import { BenchControlError, SphairaError, TitleLibrary, hex, utf8 } from '@phone-bench/core';

// The console's side of the exchange lives with the protocol it speaks.
import { exchange, pipe, sample } from '../../core/src/switch-link/fake-sphaira.spec.js';
import { finishJob, jobStatus } from './jobs.js';
import type { JobRecord } from './jobs.js';
import { caught, inHome } from './switch-link/fake-server.spec.js';
import { exportInto, installables, offeredFile, scanLibrary } from './switch-link/sphaira-files.js';
import { findNyx, findSphaira, switchLeaseId, waitForSphaira } from './switch-link/switch-usb.js';
import { runUsbJob, startUsbJob } from './switch-link/usb-job.js';

const quiet = (): void => undefined;

function busDevice(root: string, name: string, ids: [string, string], address: number): string {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    const attributes = { idVendor: ids[0], idProduct: ids[1], busnum: '1', devnum: String(address) };
    for (const [key, value] of Object.entries(attributes)) writeFileSync(join(path, key), `${value}\n`);
    return path;
}

export default async () => {
    await describe('the files on offer', async () => {
        await it('are the installable ones, in order', async () => {
            await inHome(async (home) => {
                mkdirSync(join(home, 'sub'));
                mkdirSync(join(home, 'empty'));
                for (const name of ['Big Game.nsp', 'tiny.XCI', 'notes.txt', 'sub/dlc.nsz']) {
                    writeFileSync(join(home, name), 'x');
                }
                symlinkSync(home, join(home, 'sub', 'loop'));
                expect(installables([home]).map((path) => basename(path))).toStrictEqual([
                    'Big Game.nsp',
                    'dlc.nsz',
                    'tiny.XCI',
                ]);
                const reason = async (path: string) => (await caught(() => installables([path]))).message;
                expect(await reason(join(home, 'notes.txt'))).toMatch(/not one of/);
                expect(await reason('relative.nsp')).toMatch(/absolute/);
                expect(await reason(join(home, 'missing.nsp'))).toMatch(/no such file/);
                expect(await reason(join(home, 'empty'))).toMatch(/nothing to install/);
                writeFileSync(join(home, 'empty', 'a\nb.nsp'), 'x');
                expect(await reason(join(home, 'empty'))).toMatch(/line break/);
            });
        });

        await it('are read at any offset, also beyond 4 GiB', async () => {
            await inHome((home) => {
                const path = join(home, 'huge.xci');
                const fd = openSync(path, 'w');
                writeSync(fd, utf8('start'), 0, 5, 0);
                writeSync(fd, utf8('end'), 0, 3, 5 * 2 ** 30);
                closeSync(fd);
                const file = offeredFile(path).open();
                expect(file.size).toBe(5 * 2 ** 30 + 3);
                expect(file.read(1, 3)).toStrictEqual(utf8('tar'));
                expect(file.read(5 * 2 ** 30, 100)).toStrictEqual(utf8('end'));
                expect(file.read(6 * 2 ** 30, 10).length).toBe(0);
                file.close();
            });
        });
    });

    await describe('an exported file', async () => {
        await it('gets its real name only when it is complete', async () => {
            await inHome((home) => {
                const sink = exportInto(home);
                const file = sink('/dumps/NSP/a.nsp');
                file.write(3, utf8('def'));
                file.write(0, utf8('abc'));
                expect(readdirSync(join(home, 'dumps/NSP'))).toStrictEqual(['a.nsp.temp']);
                expect(file.finish(6)).toBe(true);
                expect(readFileSync(join(home, 'dumps/NSP/a.nsp'), 'utf8')).toBe('abcdef');
                expect(existsSync(join(home, 'dumps/NSP/a.nsp.temp'))).toBe(false);
                const short = sink('x.nsp');
                short.write(0, utf8('abc'));
                expect(short.finish(100)).toBe(false);
                expect([existsSync(join(home, 'x.nsp')), existsSync(join(home, 'x.nsp.temp'))]).toStrictEqual(
                    [false, true],
                );
            });
        });

        await it('is written beyond 4 GiB', async () => {
            await inHome((home) => {
                const file = exportInto(home)('huge.nsp');
                file.write(5 * 2 ** 30, utf8('end'));
                expect(file.finish(5 * 2 ** 30 + 3)).toBe(true);
                expect(Number(statSync(join(home, 'huge.nsp')).size)).toBe(5 * 2 ** 30 + 3);
            });
        });

        await it('stays in its folder, also behind a link', async () => {
            await inHome(async (home) => {
                const out = join(home, 'out');
                mkdirSync(join(out, 'real'), { recursive: true });
                symlinkSync(join(out, 'real'), join(out, 'inside'));
                symlinkSync(home, join(out, 'outside'));
                symlinkSync(join(home, 'new.nsp'), join(out, 'dangling.nsp'));
                const file = exportInto(out)('inside/a.nsp');
                file.finish(0);
                expect(existsSync(join(out, 'real', 'a.nsp'))).toBe(true);
                for (const name of ['../evil.nsp', 'outside/evil.nsp', 'dangling.nsp']) {
                    const error = await caught(() => exportInto(out)(name));
                    expect(error instanceof SphairaError).toBe(true);
                }
                expect(readdirSync(home).sort()).toStrictEqual(['out']);
            });
        });

        await it('counts as owned when it lies in a library folder', async () => {
            await inHome((home) => {
                mkdirSync(join(home, 'deep'));
                writeFileSync(join(home, 'deep', 'Old [0100CCCC00000000][v65536].NSZ'), '');
                writeFileSync(join(home, 'Cut [0100DDDD00000000][v0].nsp.temp'), '');
                const library = new TitleLibrary();
                scanLibrary(library, home);
                expect(library.has('[0100CCCC00000000][v65536]')).toBe(true);
                expect(library.has('[0100CCCC00000000][v65537]')).toBe(false);
                expect(library.has('[0100DDDD00000000][v0]')).toBe(false);
            });
        });
    });

    await describe('the console on the bus', async () => {
        await it('is found in Sphaira mode once its endpoints are there', async () => {
            await inHome((root) => {
                busDevice(root, '1-3', ['0955', '7321'], 7);
                const path = busDevice(root, '1-9.2', ['057e', '3000'], 52);
                expect(findSphaira(root)).toBe(undefined);
                for (const address of ['81', '01']) {
                    const endpoint = join(path, '1-9.2:1.0', `ep_${address}`);
                    mkdirSync(endpoint, { recursive: true });
                    writeFileSync(join(endpoint, 'bEndpointAddress'), `${address}\n`);
                    writeFileSync(join(endpoint, 'wMaxPacketSize'), '0400\n');
                }
                const found = findSphaira(root);
                expect(found?.device.address).toBe(52);
                expect(found?.endpoints).toStrictEqual({ input: 1, output: 1, packetSize: 1024 });
                expect(switchLeaseId(found!.device)).toBe('switch-1-9_2');
            });
        });

        await it('is waited for, but not forever', async () => {
            await inHome(async (root) => {
                let now = 0;
                const waiting = { clock: () => now, sleep: async (ms: number) => void (now += ms) };
                const error = await caught(() => waitForSphaira(3, root, waiting));
                expect(error.message).toMatch(/after 3 s/);
                expect(now).toBe(3000);
            });
        });

        await it('is found in the hekate menu', async () => {
            await inHome(async (root) => {
                busDevice(root, '1-3', ['0955', '7321'], 7);
                expect((await caught(() => findNyx(root))) instanceof BenchControlError).toBe(true);
                busDevice(root, '1-9', ['11ec', 'a7e3'], 45);
                expect(findNyx(root).address).toBe(45);
            });
        });
    });

    await describe('the USB jobs', async () => {
        const ourselves = Number(GLib.file_read_link('/proc/self'));

        await it('are checked first, and a dry run starts nothing', async () => {
            await inHome(async (home) => {
                const root = join(home, 'jobs');
                const game = join(home, 'g.nsp');
                writeFileSync(game, 'abc');
                expect(startUsbJob('install', { paths: [game] }, { dryRun: true, root })).toStrictEqual({
                    kind: 'install',
                    files: [game],
                    bytes: 3,
                    wait_seconds: 600,
                    dry_run: true,
                });
                expect(existsSync(root)).toBe(false);
                const reason = async (args: object) =>
                    (await caught(() => startUsbJob('export', args, { root }))).message;
                expect(await reason({ folder: 'out' })).toMatch(
                    /folder must be an existing absolute directory/,
                );
                expect(await reason({ folder: home, library: ['/nonexistent'] })).toMatch(/library must be/);
            });
        });

        await it('install over the link, record the outcome and run one at a time', async () => {
            await inHome(async (home) => {
                const root = join(home, 'jobs');
                writeFileSync(join(home, 'g.nsp'), 'abc');
                const start = () =>
                    startUsbJob(
                        'install',
                        { paths: [join(home, 'g.nsp')] },
                        { root, spawn: () => ourselves },
                    );
                const started = start();
                expect((await caught(start)).message).toMatch(/still running/);
                const said: string[] = [];
                const directory = join(root, String(started.job));
                await exchange(
                    (link) =>
                        finishJob(directory, (spec) => runUsbJob(spec, (line) => said.push(line), link)),
                    async (console) => {
                        await console.names();
                        expect(await console.pull(0, 2)).toStrictEqual(utf8('abc'));
                        await console.quit();
                    },
                );
                const record = jobStatus(root, String(started.job)) as JobRecord;
                expect([record.state, record.opened]).toStrictEqual(['done', ['g.nsp']]);
                expect(said[said.length - 1]).toBe('g.nsp: 0 of 0 MiB');
            });
        });

        await it('export into the folder and skip what it or the library holds', async () => {
            await inHome(async (home) => {
                const [folder, library] = [join(home, 'out'), join(home, 'library')];
                mkdirSync(folder);
                mkdirSync(library);
                writeFileSync(join(library, 'A [0100AAAA00000000][v0].nsp'), '');
                writeFileSync(join(folder, 'B [0100BBBB00000000][v0].nsp'), '');
                const spec = { worker: '', kind: 'export', folder, library: [library], wait_seconds: 1 };
                const [status, answers] = await exchange(
                    (link) => runUsbJob(spec, quiet, link),
                    async (console) => {
                        const seen = [
                            await console.push('/A [0100AAAA00000000][v0].nsp', sample(9), 4),
                            await console.push('/B [0100BBBB00000000][v0].nsp', sample(9), 4),
                            await console.push('/C [0100CCCC00000000][v0].nsp', sample(300_000), 65_536),
                        ];
                        await console.quit();
                        return seen;
                    },
                );
                expect([status.state, answers]).toStrictEqual(['done', ['skipped', 'skipped', 'taken']]);
                const stored = readFileSync(join(folder, 'C [0100CCCC00000000][v0].nsp'));
                expect(hex(stored) === hex(sample(300_000))).toBe(true);
            });
        });

        await it('fail with the reason, and keep the list of what was refused', async () => {
            await inHome(async (home) => {
                const spec = { worker: '', kind: 'export', folder: home, library: [], wait_seconds: 1 };
                const [status] = await exchange(
                    (link) => runUsbJob(spec, quiet, link),
                    async (console) => {
                        await console.push('../evil.nsp', sample(9), 4);
                        await console.quit();
                    },
                );
                expect([status.state, status.refused]).toStrictEqual(['failed', ['../evil.nsp']]);
                expect(status.error).toMatch(/incomplete or refused/);

                const root = join(home, 'jobs');
                const started = startUsbJob('export', { folder: home }, { root, spawn: () => 0 });
                const directory = join(root, String(started.job));
                const [link, console] = pipe();
                await console.write(new Uint8Array(24));
                const failed = await finishJob(directory, (work) => runUsbJob(work, quiet, link));
                expect(failed.state).toBe('failed');
                expect(failed.error).toMatch(/magic/);
            });
        });
    });
};
