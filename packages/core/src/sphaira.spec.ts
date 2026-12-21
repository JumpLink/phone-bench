// Sphaira's USB protocol, without a console. The cases are those of
// test_sphaira_usb.py; the fixed frames and checksums come from that Python code.

import { describe, expect, it } from '@gjsify/unit';

import { crc32c } from './switch-link/crc32c.js';
import { SphairaError, SphairaTimeout } from './switch-link/errors.js';
import { TitleLibrary, exportSegments, parseTitleKey, serveExport } from './switch-link/sphaira-export.js';
import type { ExportSink } from './switch-link/sphaira-export.js';
import { serveInstall } from './switch-link/sphaira-install.js';
import type { OfferedFile } from './switch-link/sphaira-install.js';
import { CMD_EXPORT, CMD_OPEN, MAX_BLOCK, packPacket, unpackPacket } from './switch-link/sphaira-packet.js';
import { SphairaUsbLink } from './switch-link/sphaira-usb-link.js';
import type { BulkDevice, UsbLinkOptions } from './switch-link/sphaira-usb-link.js';
import { exchange, sample } from './switch-link/fake-sphaira.spec.js';
import { concatBytes, hex, utf8 } from './xiaomi/digest.js';

async function failure(action: () => unknown): Promise<string> {
    try {
        await action();
    } catch (error) {
        if (!(error instanceof SphairaError)) throw error;
        return error.message;
    }
    return 'no error';
}

const memoryFile = (name: string, data: Uint8Array): OfferedFile => ({
    name,
    open: () => ({
        size: data.length,
        read: (offset, length) => data.slice(offset, offset + length),
        close: () => undefined,
    }),
});

/** A sink into memory: finished files, and those that stayed unfinished. */
function memorySink(): { sink: ExportSink; files: Map<string, Uint8Array>; left: string[] } {
    const files = new Map<string, Uint8Array>();
    const left: string[] = [];
    const sink: ExportSink = (name) => {
        const path = exportSegments(name).join('/');
        let data = new Uint8Array(0);
        return {
            write(offset, block) {
                const grown = new Uint8Array(Math.max(data.length, offset + block.length));
                grown.set(data);
                grown.set(block, offset);
                data = grown;
            },
            finish(expected) {
                if (data.length !== expected) {
                    left.push(path);
                    return false;
                }
                files.set(path, data);
                return true;
            },
            abandon: () => void left.push(path),
        };
    };
    return { sink, files, left };
}

/**
 * A bulk device as the kernel shows one. `null` in `arriving` is five seconds
 * of silence: the transfer times out, and what it had received is lost.
 */
class FakeBulk implements BulkDevice {
    readonly calls: string[] = [];
    readonly sent: Uint8Array[] = [];
    now = 0;
    /** Bytes the console still takes before it stops. */
    takes = Number.POSITIVE_INFINITY;
    /** Silences before the console takes anything. */
    deaf = 0;

    constructor(
        private readonly arriving: (Uint8Array | null)[],
        private readonly packetSize = 512,
    ) {}

    link(options: UsbLinkOptions = {}): SphairaUsbLink {
        const endpoints = { input: 1, output: 1, packetSize: this.packetSize };
        return new SphairaUsbLink(this, endpoints, { clock: () => this.now, ...options });
    }

    private silence(): never {
        this.now += 5000;
        throw Object.assign(new Error('the USB bulk transfer timed out'), { name: 'AbortError' });
    }

    async transferIn(_endpoint: number, length: number): Promise<{ data: DataView; status: string }> {
        this.calls.push(`read ${length}`);
        const got: Uint8Array[] = [];
        let room = length;
        while (room > 0) {
            const next = this.arriving.shift();
            if (next === undefined || next === null) this.silence();
            const part = next.subarray(0, Math.min(room, this.packetSize));
            if (part.length < next.length) this.arriving.unshift(next.subarray(part.length));
            got.push(part);
            room -= part.length;
            // A short packet ends a USB transfer.
            if (part.length < this.packetSize) break;
        }
        const data = Uint8Array.from(concatBytes(...got));
        return { data: new DataView(data.buffer), status: 'ok' };
    }

    async transferOut(_endpoint: number, data: Uint8Array): Promise<{ bytesWritten: number }> {
        this.calls.push(`write ${data.length}`);
        if (this.deaf > 0) {
            this.deaf -= 1;
            this.silence();
        }
        if (data.length > this.takes) this.silence();
        this.takes -= data.length;
        this.sent.push(Uint8Array.from(data));
        return { bytesWritten: data.length };
    }

    async reset(): Promise<void> {
        this.calls.push('reset');
    }
    async releaseInterface(): Promise<void> {
        this.calls.push('release');
    }
    async close(): Promise<void> {
        this.calls.push('close');
    }
}

export default async () => {
    await describe('Sphaira packets', async () => {
        await it('carry the CRC32C that Python computes', async () => {
            expect(crc32c(utf8('123456789'))).toBe(0xe3069283);
            expect(crc32c(new Uint8Array(0))).toBe(0);
            expect(crc32c(new Uint8Array(32))).toBe(0x8a9136aa);
            expect(crc32c(new Uint8Array(32).fill(0xff))).toBe(0x62a8ab43);
            const run = Uint8Array.from({ length: 256 }, (_value, i) => i);
            const long = concatBytes(run, run, run, utf8('xyz'));
            expect(crc32c(long)).toBe(0x665d3f04);
            expect(crc32c(long.subarray(301), crc32c(long.subarray(0, 301)))).toBe(0x665d3f04);
        });

        await it('are byte for byte those of Python', async () => {
            expect(hex(packPacket(1, 2, 3, 4))).toBe('30485053010000000200000003000000040000007ccf2c89');
            expect(hex(packPacket(0, 0x12345678, 0xffffffff, 0x80000000))).toBe(
                '304850530000000078563412ffffffff0000008038d0d0f2',
            );
            expect(hex(packPacket(1))).toBe('304850530100000000000000000000000000000086d1a94b');
        });

        await it('are checked when they are read', async () => {
            expect(unpackPacket(packPacket(1, 2, 3, 0xfffffffe))).toStrictEqual([1, 2, 3, 0xfffffffe]);
            const bad = packPacket(1);
            bad[8] = 1;
            expect(await failure(() => unpackPacket(bad))).toMatch(/CRC32C/);
            expect(await failure(() => unpackPacket(new Uint8Array(24)))).toMatch(/magic/);
            expect(await failure(() => unpackPacket(new Uint8Array(8)))).toMatch(/short/);
        });
    });

    await describe('the USB install', async () => {
        const files = [
            memoryFile('Big Game [0100AAAA00000000][v0].nsp', sample(300_000)),
            memoryFile('dlc.nsz', new Uint8Array(70_000).fill(0x64)),
            memoryFile('tiny.xci', utf8('xy')),
        ];

        await it('lets the console pull every block, even out of order', async () => {
            const [report, [names, ...pulled]] = await exchange(
                (link) => serveInstall(link, files),
                async (console) => {
                    const result = [
                        await console.names(),
                        await console.pull(0, 30_000, true),
                        await console.pull(1, 70_000),
                        await console.pull(2, 4096),
                    ] as const;
                    await console.quit();
                    return result;
                },
            );
            expect(names).toStrictEqual(files.map((file) => file.name));
            expect(hex(pulled[0]) === hex(sample(300_000))).toBe(true);
            expect(pulled[1].length).toBe(70_000);
            expect(pulled[2]).toStrictEqual(utf8('xy'));
            expect(report.opened).toStrictEqual(names);
        });

        await it('answers a bad index and an oversized request with errors', async () => {
            const message = await failure(() =>
                exchange(
                    (link) => serveInstall(link, files),
                    async (console) => {
                        await console.names();
                        await console.send(CMD_OPEN, 5);
                        await console.error();
                        await console.send(CMD_OPEN, 0);
                        await console.ok();
                        await console.send(0, 0, MAX_BLOCK + 1);
                        await console.error();
                    },
                ),
            );
            expect(message).toMatch(/at once/);
        });

        await it('does not report a file as opened that could not be opened', async () => {
            const gone: OfferedFile = {
                name: 'gone.nsp',
                open: () => {
                    throw new Error('ENOENT');
                },
            };
            const [report] = await exchange(
                (link) => serveInstall(link, [gone]),
                async (console) => {
                    await console.names();
                    await console.send(CMD_OPEN, 0);
                    await console.error();
                    await console.quit();
                },
            );
            expect(report).toStrictEqual({ offered: ['gone.nsp'], opened: [] });
        });

        await it('sends a size beyond 32 bits in two halves', async () => {
            const huge: OfferedFile = {
                name: 'huge.xci',
                open: () => ({
                    size: 5 * 2 ** 32 + 9,
                    read: (offset) => utf8(String(offset)),
                    close: () => undefined,
                }),
            };
            const [, seen] = await exchange(
                (link) => serveInstall(link, [huge]),
                async (console) => {
                    await console.names();
                    await console.send(CMD_OPEN, 0);
                    const size = await console.ok();
                    await console.send(3, 7, 64);
                    const [, length] = await console.ok();
                    const block = await console.link.read(length);
                    await console.send(0, 0, 0);
                    await console.ok();
                    await console.quit();
                    return [size.slice(1, 3), block] as const;
                },
            );
            expect(seen[0]).toStrictEqual([5, 9]);
            expect(seen[1]).toStrictEqual(utf8(String(3 * 2 ** 32 + 7)));
        });
    });

    await describe('the USB export', async () => {
        await it('stores files under their names, and asks again for a block with a bad CRC', async () => {
            const { sink, files, left } = memorySink();
            const game = 'Game [0100BBBB00000000][v65536].nsp';
            const [report] = await exchange(
                (link) => serveExport(link, sink),
                async (console) => {
                    await console.push(game, sample(200_000), 65_536, true);
                    await console.push('/saves/Game.zip', utf8('zip'), 100);
                    await console.quit();
                },
            );
            expect(hex(files.get(game) as Uint8Array) === hex(sample(200_000))).toBe(true);
            expect(files.get('saves/Game.zip')).toStrictEqual(utf8('zip'));
            expect([report.received.length, left.length]).toStrictEqual([2, 0]);
        });

        await it('skips the titles the host has', async () => {
            const library = new TitleLibrary();
            expect(library.add('Old [0100CCCC00000000][v131072].nsp')).toBe(true);
            expect(library.add('no title key.nsp')).toBe(false);
            const { sink, files } = memorySink();
            const [report, answers] = await exchange(
                (link) => serveExport(link, sink, library),
                async (console) => {
                    const seen: string[] = [];
                    for (const name of [
                        'Old [0100CCCC00000000][v65536].nsp',
                        'Old [0100CCCC00000000][v196608].nsp',
                        'Old [0100CCCC00000000][v196608] copy.nsp',
                    ]) {
                        seen.push(await console.push(name, utf8('data'), 10));
                    }
                    await console.quit();
                    return seen;
                },
            );
            expect(answers).toStrictEqual(['skipped', 'taken', 'skipped']);
            expect(report.skipped.length).toBe(2);
            expect([...files.keys()]).toStrictEqual(['Old [0100CCCC00000000][v196608].nsp']);
        });

        await it('reports a transfer that ends short as incomplete', async () => {
            const { sink, files } = memorySink();
            const [report] = await exchange(
                (link) => serveExport(link, sink),
                async (console) => {
                    // Announces 100 bytes, delivers 10.
                    await console.send(CMD_EXPORT, 5, 100, 0);
                    await console.ok();
                    await console.link.write(utf8('x.nsp'));
                    await console.ok();
                    await console.block(0, sample(10), crc32c(sample(10)));
                    await console.ok();
                    await console.send(0, 0, 0, 0);
                    await console.ok();
                    await console.quit();
                },
            );
            expect(report.incomplete).toStrictEqual(['x.nsp']);
            expect(files.size).toBe(0);
        });

        await it('leaves the file unfinished when the console vanishes', async () => {
            const { sink, files, left } = memorySink();
            let caught = false;
            try {
                await exchange(
                    (link) => serveExport(link, sink),
                    async (console) => {
                        await console.send(CMD_EXPORT, 5, 100, 0);
                        await console.ok();
                        await console.link.write(utf8('x.nsp'));
                        await console.ok();
                    },
                );
            } catch {
                caught = true;
            }
            expect([caught, files.size, left]).toStrictEqual([true, 0, ['x.nsp']]);
        });

        await it('refuses a name that leaves the folder, and ends when it comes again', async () => {
            const evil = '../evil.nsp';
            const [report, answer] = await exchange(
                (link) => serveExport(link, memorySink().sink),
                async (console) => {
                    const first = await console.push(evil, utf8('x'), 10);
                    await console.quit();
                    return first;
                },
            );
            expect(answer).toBe('refused');
            expect(report.refused).toStrictEqual([evil]);
            const twice = await failure(() =>
                exchange(
                    (link) => serveExport(link, memorySink().sink),
                    async (console) => {
                        await console.push(evil, utf8('x'), 10);
                        await console.push(evil, utf8('x'), 10);
                    },
                ),
            );
            expect(twice).toMatch(/refusing the export name/);
        });

        await it('refuses a name longer than any path', async () => {
            const message = await failure(() =>
                exchange(
                    (link) => serveExport(link, memorySink().sink),
                    async (console) => {
                        await console.send(CMD_EXPORT, 0xffffffff, 1, 0);
                        await console.error();
                    },
                ),
            );
            expect(message).toMatch(/file name of 4294967295 bytes/);
        });

        await it('takes names apart as Python does', async () => {
            const good: [string, string][] = [
                ['/dumps/NSP/a.nsp', 'dumps/NSP/a.nsp'],
                ['./a.nsp', 'a.nsp'],
                ['a//b.nsp', 'a/b.nsp'],
                ['a/./b', 'a/b'],
                ['...', '...'],
                ['a/', 'a'],
                ['..a/b', '..a/b'],
            ];
            for (const [name, path] of good) expect(exportSegments(name).join('/')).toBe(path);
            for (const bad of [
                '../evil.nsp',
                '/../evil.nsp',
                'a/../../evil.nsp',
                'a\\b.nsp',
                'a\0b',
                '',
                '/',
                '.',
            ])
                expect(await failure(() => exportSegments(bad))).toMatch(/refusing the export name/);
            expect(parseTitleKey('x [0100abcd00000000]  [v65536].nsp')).toStrictEqual({
                id: '0100ABCD00000000',
                version: 65536,
            });
            expect(parseTitleKey('x [0100abcd0000000][v1]')).toBe(undefined);
        });
    });

    await describe('the USB link', async () => {
        const HEADER = packPacket(CMD_EXPORT, 3, 10);

        await it('waits far longer than one transfer for the first packet', async () => {
            const device = new FakeBulk([null, null, null, HEADER]);
            expect(await device.link().read(24)).toStrictEqual(HEADER);
            expect(device.now).toBe(15_000);
            expect(device.calls).toStrictEqual(['read 24', 'read 24', 'read 24', 'read 24']);
        });

        await it('loses its patience in the end', async () => {
            const device = new FakeBulk([]);
            let caught: unknown;
            try {
                await device.link({ patienceMs: 600_000 }).read(24);
            } catch (error) {
                caught = error;
            }
            expect(caught instanceof SphairaTimeout).toBe(true);
            expect(device.now).toBe(600_000);
        });

        await it('reads a block as one packet and then in large pieces', async () => {
            const block = sample(200_000);
            const device = new FakeBulk([null, block]);
            expect(hex(await device.link().read(200_000)) === hex(block)).toBe(true);
            expect(device.calls).toStrictEqual([
                'read 512',
                'read 512',
                'read 65536',
                'read 65536',
                'read 65536',
                `read ${200_000 - 512 - 3 * 65536}`,
            ]);
        });

        await it('never repeats a large read, whose bytes the kernel threw away', async () => {
            const device = new FakeBulk([sample(512), sample(1024), null, sample(4096)]);
            const link = device.link();
            expect(await failure(() => link.read(4096))).toMatch(/middle of a block/);
            const before = device.calls.length;
            expect(await failure(() => link.read(24))).toMatch(/middle of a block/);
            expect(device.calls.length).toBe(before);
        });

        await it('gives up on a console that sends nothing but empty transfers', async () => {
            const empty = Array.from({ length: 20 }, () => new Uint8Array(0));
            expect(await failure(() => new FakeBulk(empty).link().read(24))).toMatch(/empty transfers/);
            const device = new FakeBulk([new Uint8Array(0), HEADER]);
            expect(await device.link().read(24)).toStrictEqual(HEADER);
        });

        await it('writes a block unchanged, repeating only its first packet', async () => {
            const block = sample(70_000);
            const device = new FakeBulk([]);
            device.deaf = 2;
            await device.link().write(block);
            expect(hex(concatBytes(...device.sent)) === hex(block)).toBe(true);
            expect(device.calls).toStrictEqual([
                'write 512',
                'write 512',
                'write 512',
                'write 65536',
                `write ${70_000 - 512 - 65536}`,
            ]);
            const stalled = new FakeBulk([]);
            stalled.takes = 512;
            expect(await failure(() => stalled.link().write(block))).toMatch(/middle of a block/);
        });

        await it('puts the reason of a failed transfer into words', async () => {
            const device = new FakeBulk([]);
            device.transferIn = async () => {
                throw Object.assign(new Error('raw'), { name: 'NetworkError' });
            };
            expect(await failure(() => device.link().read(24))).toBe('raw');
            const explain = () => 'the console left the USB bus';
            expect(await failure(() => device.link({ explain }).read(24))).toBe(
                'the console left the USB bus',
            );
        });

        await it('gets a lost header again with an error result', async () => {
            const device = new FakeBulk([null, HEADER]);
            const link = device.link();
            await link.sync(60);
            expect(device.calls).toStrictEqual(['read 24', 'write 24', 'read 24']);
            expect(device.sent[0]).toStrictEqual(packPacket(1));
            expect(await link.read(24)).toStrictEqual(HEADER);
            expect(device.calls.length).toBe(3);
        });

        await it('resets the port only after two nudges, deaf console or not', async () => {
            const device = new FakeBulk([null, null, null, HEADER]);
            device.deaf = 2;
            await device.link().sync(60);
            expect(device.calls.map((call) => call.split(' ')[0])).toStrictEqual([
                'read',
                'write',
                'read',
                'write',
                'read',
                'reset',
                'read',
            ]);
        });

        await it('gives up on the header at the deadline', async () => {
            expect(await failure(() => new FakeBulk([]).link().sync(60))).toMatch(/no header in 60 s/);
        });

        await it('closes even when the console is gone', async () => {
            const device = new FakeBulk([]);
            device.releaseInterface = async () => {
                throw new Error('gone');
            };
            await device.link().close();
            expect(device.calls).toStrictEqual(['close']);
        });
    });
};
