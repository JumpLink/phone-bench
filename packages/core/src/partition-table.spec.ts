import { describe, expect, it } from '@gjsify/unit';

import {
    LINUX_RESERVE,
    crc32,
    cutPartition,
    joinPartitions,
    sameTable,
    soundCopy,
    tablePieces,
    linuxRoom,
    partitionBytes,
    partitionNamed,
    partitionSize,
    partitionSizeText,
    planSharedPartition,
    readExt4,
    readPartitionTable,
} from './index.js';
import type { DiskEnds } from './index.js';

const GIB = 2 ** 30;
const END = 64 * 1024;
const GUID = '01234567-89AB-CDEF-0123-456789ABCDEF';

const failure = (work: () => unknown): string => {
    try {
        work();
        return '';
    } catch (error) {
        return (error as Error).message;
    }
};

type Row = readonly [number: number, name: string, first: number, last: number];

/** A disk of 32 GiB in sectors of 4096 bytes. */
const SECTORS = (32 * GIB) / 4096;
const LINUX: Row = [35, 'linux', 1024, 1023 + (24 * GIB) / 4096];
const ROWS: readonly Row[] = [[1, 'persist', 256, 511], LINUX, [3, 'last', LINUX[3] + 257, LINUX[3] + 300]];

function copy(rows: readonly Row[], slots: number, own: number, entriesAt: number): [Uint8Array, Uint8Array] {
    const entries = new Uint8Array(slots * 128);
    const all = new DataView(entries.buffer);
    for (const [number, name, first, last] of rows) {
        const at = (number - 1) * 128;
        entries.fill(number, at, at + 32);
        all.setBigUint64(at + 32, BigInt(first), true);
        all.setBigUint64(at + 40, BigInt(last), true);
        all.setBigUint64(at + 48, 5n, true);
        [...name].forEach((letter, n) => all.setUint16(at + 56 + n * 2, letter.charCodeAt(0), true));
    }
    const header = new Uint8Array(4096);
    const view = new DataView(header.buffer);
    header.set(new TextEncoder().encode('EFI PART'));
    view.setUint32(8, 0x10000, true);
    view.setUint32(12, 92, true);
    [own, own === 1 ? SECTORS - 1 : 1, 6, SECTORS - 7].forEach((value, n) =>
        view.setBigUint64(24 + n * 8, BigInt(value), true),
    );
    header.fill(0xab, 56, 72);
    view.setBigUint64(72, BigInt(entriesAt), true);
    view.setUint32(80, slots, true);
    view.setUint32(84, 128, true);
    view.setUint32(88, crc32(entries), true);
    view.setUint32(16, crc32(header.subarray(0, 92)), true);
    return [header, entries];
}

function disk(rows = ROWS, { slots = 64, second = rows }: { slots?: number; second?: readonly Row[] } = {}) {
    const [head, tail] = [new Uint8Array(END), new Uint8Array(END)];
    const [header, entries] = copy(rows, slots, 1, 2);
    head.fill(0x77, 0, 512);
    head.set(header, 4096);
    head.set(entries, 2 * 4096);
    const [other, again] = copy(second, slots, SECTORS - 1, SECTORS - 5);
    tail.set(again, END - 5 * 4096);
    tail.set(other, END - 4096);
    return { sectorSize: 4096, sectors: SECTORS, head, tail } satisfies DiskEnds;
}

/** The start of an ext4 file system with blocks of 4096 bytes. */
function ext4(bytes: number, used: number): Uint8Array {
    const head = new Uint8Array(4096);
    const view = new DataView(head.buffer, 1024);
    view.setUint32(0x4, bytes / 4096, true);
    view.setUint32(0xc, (bytes - used) / 4096, true);
    view.setUint32(0x18, 2, true);
    view.setUint16(0x38, 0xef53, true);
    view.setUint32(0x60, 0xc0, true);
    return head;
}

const shared = { from: 'linux', name: 'shared', guid: GUID, bytes: 4 * GIB };

export default async () => {
    await describe('the partition table of a phone', async () => {
        await it('is read by number, with the place of each partition', async () => {
            const table = readPartitionTable(disk());
            expect(table.partitions.map(({ number, name }) => `${number} ${name}`)).toStrictEqual([
                '1 persist',
                '3 last',
                '35 linux',
            ]);
            const linux = partitionNamed(table, 'linux');
            expect(linux === undefined ? 0 : partitionBytes(table, linux)).toBe(24 * GIB);
            expect(partitionNamed(table, 'shared')).toBeUndefined();
        });

        await it('gives names without anything a terminal would obey', async () => {
            const { partitions } = readPartitionTable(
                disk([[1, 'a\u001b[2J\u009b\u202e\nb', 256, 511], LINUX]),
            );
            expect(partitions.map(({ name }) => name)).toStrictEqual(['a?[2J???b', 'linux']);
        });

        await it('is refused with any fault, and never repaired', async () => {
            const spoiled = (change: (ends: ReturnType<typeof disk>) => void): string => {
                const ends = disk();
                change(ends);
                return failure(() => readPartitionTable(ends));
            };
            const bad = 'not as it should be';
            for (const at of [4096, 4096 + 16, 4096 + 24, 4096 + 60, 4096 + 88, 2 * 4096 + 40, 3 * 4096]) {
                expect(spoiled(({ head }) => head.set([(head[at] as number) ^ 1], at))).toContain(bad);
            }
            for (const at of [END - 4096, END - 4096 + 72, END - 5 * 4096 + 5]) {
                expect(spoiled(({ tail }) => tail.set([(tail[at] as number) ^ 1], at))).toContain(bad);
            }
            expect(failure(() => readPartitionTable({ ...disk(), sectorSize: 512 }))).toContain(bad);
            expect(failure(() => readPartitionTable({ ...disk(), sectors: SECTORS + 1 }))).toContain(bad);
            const moved = ROWS.map(([number, name, first, last]): Row => [number, `${name}2`, first, last]);
            expect(failure(() => readPartitionTable(disk(ROWS, { second: moved })))).toContain('copies');
            const across: Row = [4, 'across', 500, 600];
            expect(failure(() => readPartitionTable(disk([...ROWS, across])))).toContain(bad);
            const outside: Row = [4, 'outside', SECTORS - 6, SECTORS - 6];
            expect(failure(() => readPartitionTable(disk([...ROWS, outside])))).toContain(bad);
        });

        await it('gets one partition cut in two and keeps every other byte', async () => {
            const before = disk();
            const old = { head: before.head.slice(), tail: before.tail.slice() };
            const { ends, table, number, added } = cutPartition(before, shared);
            expect([number, added]).toStrictEqual([35, 36]);
            const [linux, fresh] = [partitionNamed(table, 'linux'), partitionNamed(table, 'shared')];
            expect([linux?.first, linux?.last]).toStrictEqual([1024, 1023 + (20 * GIB) / 4096]);
            expect([fresh?.first, fresh?.last]).toStrictEqual([1024 + (20 * GIB) / 4096, LINUX[3]]);
            expect(fresh?.guid).toBe(GUID);
            // The bytes that were given stay as they were.
            expect(before.head).toStrictEqual(old.head);
            const changed = (one: Uint8Array, other: Uint8Array, base: number): boolean =>
                one.every((byte, at) => {
                    const place = at - base;
                    const inEntries = place >= 34 * 128 + 40 && place < 36 * 128;
                    return byte === other[at] || inEntries;
                });
            const sums = (bytes: Uint8Array, header: number): Uint8Array => {
                const copied = bytes.slice();
                copied.fill(0, header + 16, header + 20);
                return copied.fill(0, header + 88, header + 92);
            };
            expect(changed(sums(ends.head, 4096), sums(old.head, 4096), 2 * 4096)).toBe(true);
            const [last, entries] = [END - 4096, END - 5 * 4096];
            expect(changed(sums(ends.tail, last), sums(old.tail, last), entries)).toBe(true);
        });

        await it('comes back byte by byte when the two partitions are joined', async () => {
            const { ends } = cutPartition(disk(), shared);
            const back = joinPartitions(ends, 'linux', 'shared');
            expect([back.ends.head, back.ends.tail]).toStrictEqual([disk().head, disk().tail]);
            const apart = disk([...ROWS, [36, 'shared', LINUX[3] + 10, LINUX[3] + 20]]);
            expect(failure(() => joinPartitions(apart, 'linux', 'shared'))).toContain('right behind');
            expect(failure(() => joinPartitions(disk(), 'linux', 'shared'))).toContain('no partition');
        });

        await it('is written with each header last, and only where the table lies', async () => {
            const { ends, table } = cutPartition(disk(), shared);
            const at = (side: 'head' | 'tail') => tablePieces(ends, side).map(({ sector }) => sector);
            expect([at('head'), at('tail')]).toStrictEqual([
                [2, 1],
                [SECTORS - 5, SECTORS - 1],
            ]);
            const written = { ...disk(), head: disk().head.slice() };
            for (const { sector, bytes } of tablePieces(ends, 'head')) written.head.set(bytes, sector * 4096);
            expect(sameTable(written, ends, table, ['head'])).toBe(true);
            expect(sameTable(written, ends, table)).toBe(false);
            expect([soundCopy(written, 'head'), soundCopy(written, 'tail')]).toStrictEqual([true, true]);
            written.head.fill(0, 2 * 4096, 2 * 4096 + 200);
            expect([soundCopy(written, 'head'), soundCopy(written, 'tail')]).toStrictEqual([false, true]);
            // What lies in the partitions beside the table may change.
            const later = { ...ends, head: ends.head.slice().fill(1, 6 * 4096) };
            expect(sameTable(later, ends, table)).toBe(true);
        });

        await it('is not cut where that does not fit', async () => {
            const cut = (ends: DiskEnds, bytes = shared.bytes) =>
                failure(() => cutPartition(ends, { ...shared, bytes }));
            expect(cut(disk(), 24 * GIB)).toContain('not enough room');
            expect(cut(disk(), 0)).toContain('not enough room');
            expect(cut(disk(ROWS, { slots: 35 }))).toContain('no room for one more');
            expect(cut(disk([[1, 'persist', 256, 511]]))).toContain('no partition with the name "linux"');
            expect(cut(disk([...ROWS, [36, 'shared', 520, 600]]))).toContain('already');
            expect(cut(disk([...ROWS, [36, 'linux', 520, 600]]))).toContain('more than one');
        });
    });

    await describe('the room for the shared folders', async () => {
        const facts = (used: number, minimum?: number) => {
            const ends = disk();
            const linux = readExt4(ext4(24 * GIB, used));
            if (linux === undefined) throw new Error('no ext4');
            return {
                ends,
                table: readPartitionTable(ends),
                linux,
                ...(minimum !== undefined && { minimum }),
            };
        };

        await it('is what Linux neither uses nor needs as its reserve', async () => {
            expect(readExt4(ext4(24 * GIB, 5 * GIB))).toStrictEqual({
                blockSize: 4096,
                bytes: 24 * GIB,
                used: 5 * GIB,
            });
            expect(readExt4(new Uint8Array(4096))).toBeUndefined();
            const free = 24 * GIB - LINUX_RESERVE - 2 ** 20;
            expect(linuxRoom(facts(5 * GIB)).largestShared).toBe(free - 5 * GIB);
            expect(linuxRoom(facts(5 * GIB, 7 * GIB)).largestShared).toBe(free - 7 * GIB);
            expect(linuxRoom(facts(19.5 * GIB)).largestShared).toBe(0);
        });

        await it('makes a plan, or says how much there is', async () => {
            const { linux, shared: fresh, linuxBlocks } = planSharedPartition(facts(5 * GIB), 10 * GIB, GUID);
            expect([linux.bytes, fresh.bytes]).toStrictEqual([14 * GIB, 10 * GIB]);
            expect([linux.number, fresh.number, linuxBlocks]).toStrictEqual([35, 36, (14 * GIB) / 4096]);
            const { largestShared } = linuxRoom(facts(5 * GIB));
            expect(planSharedPartition(facts(5 * GIB), largestShared, GUID).shared.bytes).toBe(largestShared);
            for (const wanted of [16 * GIB, 24 * GIB, 1000 * GIB]) {
                expect(failure(() => planSharedPartition(facts(5 * GIB), wanted, GUID))).toContain(
                    'at the most',
                );
            }
            expect(failure(() => planSharedPartition(facts(20 * GIB), GIB, GUID))).toContain(
                'no room to give',
            );
            const larger = { ...facts(5 * GIB), linux: { blockSize: 4096, bytes: 25 * GIB, used: GIB } };
            expect(failure(() => linuxRoom(larger))).toContain('larger than its partition');
        });

        await it('is shown in a unit that says something', async () => {
            const sizes = [30 * GIB, 1.5 * GIB, GIB - 2 ** 20, 2 ** 20, 1.5 * 2 ** 20, 512 * 1024, 4096, 512];
            expect(sizes.map(partitionSizeText)).toStrictEqual([
                '30.0 GiB',
                '1.5 GiB',
                '1023 MiB',
                '1 MiB',
                '1.5 MiB',
                '512 KiB',
                '4 KiB',
                '1 KiB',
            ]);
        });

        await it('is named in whole GiB or MiB', async () => {
            expect([partitionSize('20G'), partitionSize(' 1500 MiB')]).toStrictEqual([
                20 * GIB,
                1500 * 2 ** 20,
            ]);
            for (const wrong of ['', '20', '-5G', '1.5G', '500M', '0G', '20GB', '20T']) {
                expect(failure(() => partitionSize(wrong))).toContain('20G');
            }
        });
    });
};
