// The room on a phone for the partition `shared`. It only reads: the partition table, the size of Linux, and what a
// cut would make of them.

import GLib from 'gi://GLib';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import {
    DISK_END_BYTES,
    EXT4_HEAD_BYTES,
    InstallError,
    LINUX_PARTITION,
    SHARED_PARTITION,
    _,
    fmt,
    linuxRoom,
    partitionBytes,
    partitionNamed,
    plainRows,
    planSharedPartition,
    readExt4,
    readPartitionTable,
} from '@phone-bench/core';
import type { DiskEnds } from '@phone-bench/core';

import type { SharedPartitionState } from './api.js';
import { withPhone, withRoot } from './partitions.js';
import type { AsRoot } from './partitions.js';
import type { SeenPhone } from './phones.js';
import { workDirectory } from './prepare.js';
import { COMMAND_MS } from './restart.js';
import type { SystemsContext } from './seams.js';

/** What the kernel of the phone says about `linux` and the disk it lies on. Its sizes count in 512 bytes. */
const WHERE = [
    `p=$(readlink -f /dev/block/by-name/${LINUX_PARTITION})`,
    'n=${p##*/}',
    's=$(readlink -f /sys/class/block/$n)',
    'd=${s%/*}',
    'd=${d##*/}',
    'echo "linux $n"',
    'echo "disk $d"',
    'echo "number $(cat $s/partition 2>/dev/null)"',
    'echo "start $(cat $s/start 2>/dev/null)"',
    'echo "size $(cat $s/size 2>/dev/null)"',
    'echo "sectors $(cat /sys/class/block/$d/size 2>/dev/null)"',
    'echo "sector $(cat /sys/class/block/$d/queue/logical_block_size 2>/dev/null)"',
    `if [ -b /dev/block/by-name/${SHARED_PARTITION} ]; then echo "shared yes"; fi`,
].join('; ');
const KERNEL_SECTOR = 512;

interface Place {
    readonly linux: string;
    readonly disk: string;
    readonly number: number;
    /** In bytes. */
    readonly start: number;
    readonly size: number;
    readonly diskSize: number;
    readonly sectorSize: number;
    readonly shared: boolean;
}

/** The names go into commands for root and the numbers into sums: only plain ones pass. */
function parsePlace(stdout: string): Place {
    const said = new Map(
        plainRows(stdout).map((row) => {
            const [word = '', value = ''] = row.split(' ');
            return [word, value];
        }),
    );
    const number = (word: string): number => {
        const value = said.get(word) ?? '';
        return /^\d{1,15}$/.test(value) ? Number(value) : 0;
    };
    const [linux = '', disk = ''] = [said.get('linux'), said.get('disk')];
    const sectorSize = number('sector');
    if (![linux, disk].every((name) => /^[a-z][a-z0-9]*$/.test(name)) || number('number') === 0) {
        throw new InstallError(
            fmt(_('the phone has no partition with the name "{name}"'), { name: LINUX_PARTITION }),
        );
    }
    if (sectorSize !== 512 && sectorSize !== 4096) {
        throw new InstallError(_('the phone does not say how its storage is divided'));
    }
    return {
        linux,
        disk,
        number: number('number'),
        start: number('start') * KERNEL_SECTOR,
        size: number('size') * KERNEL_SECTOR,
        diskSize: number('sectors') * KERNEL_SECTOR,
        sectorSize,
        shared: said.has('shared'),
    };
}

/** See `SystemsBackend.sharedPartition`. */
export const sharedPartition = (
    context: SystemsContext,
    port: string,
    bytes?: number,
): Promise<SharedPartitionState> =>
    withPhone(context, port, 'phone-bench system-shared-partition', (phone) =>
        withRoot(context, phone, async (asRoot) => {
            const directory = workDirectory(context);
            try {
                return await look(context, phone, asRoot, join(directory, 'piece'), bytes);
            } finally {
                rmSync(directory, { recursive: true, force: true });
            }
        }),
    );

async function look(
    context: SystemsContext,
    { target }: SeenPhone,
    asRoot: AsRoot,
    file: string,
    bytes: number | undefined,
): Promise<SharedPartitionState> {
    const say = async (command: string): Promise<string> =>
        (await context.adb.run(['-s', target, 'shell', asRoot(command)], { timeoutMs: COMMAND_MS })).stdout;
    const piece = async (device: string, block: number, skip: number, count: number): Promise<Uint8Array> => {
        const wanted = block * count;
        const command = `dd if=/dev/block/${device} bs=${block} skip=${skip} count=${count} 2>/dev/null`;
        await context.adb.run(['-s', target, 'exec-out', asRoot(command)], {
            timeoutMs: COMMAND_MS,
            stdoutPath: file,
            // The phone decides how much it sends.
            maxFileBytes: wanted * 2,
        });
        const read = new Uint8Array(readFileSync(file));
        if (read.length === wanted) return read;
        throw new InstallError(
            fmt(_('only {size} of {bytes} bytes arrived'), { size: read.length, bytes: wanted }),
        );
    };

    const place = parsePlace(await say(WHERE));
    const { linux: device, disk, sectorSize } = place;
    const sectors = place.diskSize / sectorSize;
    const count = DISK_END_BYTES / sectorSize;
    if (!Number.isInteger(sectors) || sectors < count * 2) {
        throw new InstallError(_('the phone does not say how its storage is divided'));
    }
    const ends: DiskEnds = {
        sectorSize,
        sectors,
        head: await piece(disk, sectorSize, 0, count),
        tail: await piece(disk, sectorSize, sectors - count, count),
    };
    const table = readPartitionTable(ends);
    const own = partitionNamed(table, LINUX_PARTITION);
    if (
        own?.number !== place.number ||
        own.first * sectorSize !== place.start ||
        partitionBytes(table, own) !== place.size
    ) {
        throw new InstallError(
            _(
                'the phone still works with another partition table than the one on its storage; restart it first',
            ),
        );
    }

    const linux = readExt4(await piece(device, EXT4_HEAD_BYTES, 0, 1));
    const exists = place.shared || partitionNamed(table, SHARED_PARTITION) !== undefined;
    const problems = [
        ...(exists ? [fmt(_('the phone has a partition "{name}" already'), { name: SHARED_PARTITION })] : []),
        ...(linux === undefined
            ? [
                  _(
                      'the file system of Linux is not ext4, or it is encrypted; the bench can only make ext4 smaller',
                  ),
              ]
            : []),
    ];
    const state = {
        sectorSize,
        partitions: table.partitions.map(({ number, name, first, last }) => ({
            number,
            name,
            first,
            last,
            bytes: partitionBytes(table, { first, last }),
        })),
        problems,
    };
    if (linux === undefined) {
        if (bytes !== undefined) throw new InstallError(problems.join(' '));
        return state;
    }
    // It only looks: with -P it opens the file system for reading.
    const blocks = /:\s*(\d{1,15})\s*$/m.exec(
        await say(`resize2fs -P /dev/block/${device} 2>/dev/null`),
    )?.[1];
    const facts = {
        ends,
        table,
        linux,
        ...(blocks !== undefined && { minimum: Number(blocks) * linux.blockSize }),
    };
    const { largestShared, ...sizes } = linuxRoom(facts);
    // There is one already: what a second one could get is no news.
    const room = exists ? sizes : { ...sizes, largestShared };
    if (bytes === undefined) return { ...state, room };
    if (exists) throw new InstallError(problems.join(' '));
    // The GUID is for this look only; the partition gets its own when it is made.
    return { ...state, room, plan: planSharedPartition(facts, bytes, GLib.uuid_string_random()) };
}
