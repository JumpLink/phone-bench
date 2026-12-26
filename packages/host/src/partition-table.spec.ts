// The table that core computes, held against what sgdisk and sfdisk make of the same disk.
//
// The disks are empty files. sgdisk takes a file for a disk with sectors of 512 bytes, so 4096 is compared with
// sfdisk alone.

import {
    closeSync,
    copyFileSync,
    ftruncateSync,
    openSync,
    mkdtempSync,
    readSync,
    rmSync,
    statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from '@gjsify/unit';

import { DISK_END_BYTES, LINUX_TYPE, cutPartition, readPartitionTable } from '@phone-bench/core';
import type { DiskEnds } from '@phone-bench/core';

import { runProgram } from './program.js';
import { hasAllPrograms } from './syringe.js';

const MIB = 2 ** 20;
const GUID = '01234567-89AB-4DEF-8123-456789ABCDEF';
const OTHER_TYPE = 'EBD0A0A2-B9E5-4433-87C0-68B6B72699C7';

const must = (argv: readonly string[], stdin?: string): string => {
    const { ok, stdout, stderr } = runProgram(argv, { ...(stdin !== undefined && { stdin }) });
    if (ok) return stdout;
    throw new Error(`${argv.join(' ')}: ${stderr}`);
};

export function emptyFile(path: string, bytes: number): void {
    const file = openSync(path, 'w');
    ftruncateSync(file, bytes);
    closeSync(file);
}

export function piece(path: string, at: number, bytes: number): Uint8Array {
    const file = openSync(path, 'r');
    const read = new Uint8Array(bytes);
    readSync(file, read, 0, bytes, at);
    closeSync(file);
    return read;
}

/** What sfdisk needs for partitions like those of a phone: many small ones, `linux` as 35, one behind it. */
export function phoneTable(
    sectorSize: number,
    linuxBytes: number,
): { script: string; first: number; last: number } {
    const small = MIB / sectorSize;
    const first = 64 * small;
    const last = first + linuxBytes / sectorSize - 1;
    const rows = Array.from(
        { length: 34 },
        (_unused, at) =>
            `${at + 1} : start=${(at + 2) * small}, size=${small - 1}, type=${OTHER_TYPE}, name="part${at + 1}"`,
    );
    rows.push(
        `35 : start=${first}, size=${last - first + 1}, type=${LINUX_TYPE}, name="linux"`,
        `37 : start=${last + 1 + small}, size=${small}, type=${OTHER_TYPE}, name="behind", attrs="GUID:60"`,
    );
    return { script: `label: gpt\nunit: sectors\n\n${rows.join('\n')}\n`, first, last };
}

export const partition = (path: string, sectorSize: number, script: string): void =>
    void must(['sfdisk', '--quiet', '--sector-size', String(sectorSize), path], script);

const endsOf = (path: string, sectorSize: number): DiskEnds => {
    const { size } = statSync(path);
    return {
        sectorSize,
        sectors: size / sectorSize,
        head: piece(path, 0, DISK_END_BYTES),
        tail: piece(path, size - DISK_END_BYTES, DISK_END_BYTES),
    };
};

type Change = (path: string, sizes: { first: number; middle: number; last: number }) => void;

/** Cuts the same disk with core and with a program, and compares both ends of the disk. */
function compare(
    sectorSize: number,
    change: Change,
    prepare: (path: string) => void = () => undefined,
): void {
    const root = mkdtempSync(join(tmpdir(), 'phone-bench-table-'));
    try {
        const [before, after] = [join(root, 'before'), join(root, 'after')];
        emptyFile(before, 512 * MIB);
        const { script, first, last } = phoneTable(sectorSize, 300 * MIB);
        partition(before, sectorSize, script);
        prepare(before);
        copyFileSync(before, after);
        const cut = cutPartition(endsOf(before, sectorSize), {
            from: 'linux',
            name: 'shared',
            guid: GUID,
            bytes: 100 * MIB,
        });
        const middle = first + (200 * MIB) / sectorSize;
        change(after, { first, middle, last });
        const wanted = endsOf(after, sectorSize);
        expect(cut.ends.head).toStrictEqual(wanted.head);
        expect(cut.ends.tail).toStrictEqual(wanted.tail);
        expect(readPartitionTable(wanted)).toStrictEqual(cut.table);
        expect(cut.table.partitions).toHaveLength(37);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

const withSfdisk =
    (sectorSize: number): Change =>
    (path, { first, middle, last }) => {
        const said = must(['sfdisk', '--sector-size', String(sectorSize), '--dump', path]);
        const rows = said.split('\n').map((row) => {
            if (!row.includes('name="linux"')) return row;
            const smaller = row.replace(/size=\s*\d+/, `size=${middle - first}`);
            return `${smaller}\n${path}36 : start=${middle}, size=${last - middle + 1}, type=${LINUX_TYPE}, uuid=${GUID}, name="shared"`;
        });
        partition(path, sectorSize, rows.join('\n'));
    };

const withSgdisk: Change = (path, { first, middle, last }) => {
    const own = /unique GUID: (\S+)/.exec(must(['sgdisk', '-i', '35', path]))?.[1] ?? '';
    // prettier-ignore
    must([
        'sgdisk', '-a', '1', '-d', '35',
        '-n', `35:${first}:${middle - 1}`, '-t', `35:${LINUX_TYPE}`, '-c', '35:linux', '-u', `35:${own}`,
        '-n', `36:${middle}:${last}`, '-t', `36:${LINUX_TYPE}`, '-c', '36:shared', '-u', `36:${GUID}`,
        path,
    ]);
};

export default async () => {
    await describe('a cut partition table', async () => {
        if (hasAllPrograms(['sfdisk'])) {
            await it('is the one sfdisk makes, with sectors of 512 bytes', async () => {
                compare(512, withSfdisk(512));
            });
            await it('is the one sfdisk makes, with sectors of 4096 bytes', async () => {
                compare(4096, withSfdisk(4096));
            });
        }
        if (hasAllPrograms(['sfdisk', 'sgdisk'])) {
            await it('is the one sgdisk makes, with sectors of 512 bytes', async () => {
                // It writes the first sector of the disk its own way, so it has to touch the disk before, too.
                compare(512, withSgdisk, (path) => void must(['sgdisk', '-c', '1:first', path]));
            });
        }
    });
};
