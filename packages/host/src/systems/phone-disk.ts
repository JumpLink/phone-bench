// The storage of a phone as root sees it: where a partition lies, both ends of the disk, and what a file system
// says. All of it only reads.

import { readFileSync } from 'node:fs';

import {
    DISK_END_BYTES,
    EXT4_HEAD_BYTES,
    InstallError,
    SHARED_PARTITION,
    _,
    fmt,
    partitionBytes,
    partitionNamed,
    plainRows,
    readExt4,
} from '@phone-bench/core';
import type { DiskEnds, Ext4Facts, PartitionTable } from '@phone-bench/core';

import type { ProgramResult } from '../program.js';
import type { AsRoot } from './partitions.js';
import { COMMAND_MS } from './restart.js';
import type { SystemsContext } from './seams.js';

/** What the kernel of the phone says about a partition and the disk it lies on. Its sizes count in 512 bytes. */
const where = (name: string): string =>
    [
        `p=$(readlink -f /dev/block/by-name/${name})`,
        'n=${p##*/}',
        's=$(readlink -f /sys/class/block/$n)',
        'd=${s%/*}',
        'd=${d##*/}',
        'echo "device $n"',
        'echo "disk $d"',
        'echo "number $(cat $s/partition 2>/dev/null)"',
        'echo "start $(cat $s/start 2>/dev/null)"',
        'echo "size $(cat $s/size 2>/dev/null)"',
        'echo "sectors $(cat /sys/class/block/$d/size 2>/dev/null)"',
        'echo "sector $(cat /sys/class/block/$d/queue/logical_block_size 2>/dev/null)"',
        `if [ -b /dev/block/by-name/${SHARED_PARTITION} ]; then echo "shared yes"; fi`,
    ].join('; ');
const KERNEL_SECTOR = 512;

export interface Place {
    /** The name the kernel has for the partition, such as `sda35`. */
    readonly device: string;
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
function parsePlace(name: string, stdout: string): Place {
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
    const [device = '', disk = ''] = [said.get('device'), said.get('disk')];
    const sectorSize = number('sector');
    if (![device, disk].every((word) => /^[a-z][a-z0-9]*$/.test(word)) || number('number') === 0) {
        throw new InstallError(fmt(_('the phone has no partition with the name "{name}"'), { name }));
    }
    if (sectorSize !== 512 && sectorSize !== 4096) {
        throw new InstallError(_('the phone does not say how its storage is divided'));
    }
    return {
        device,
        disk,
        number: number('number'),
        start: number('start') * KERNEL_SECTOR,
        size: number('size') * KERNEL_SECTOR,
        diskSize: number('sectors') * KERNEL_SECTOR,
        sectorSize,
        shared: said.has('shared'),
    };
}

export class PhoneDisk {
    constructor(
        private readonly context: SystemsContext,
        private readonly target: string,
        private readonly asRoot: AsRoot,
        /** A path on this computer for what comes from the phone. */
        private readonly file: string,
    ) {}

    shell(command: string, timeoutMs = COMMAND_MS): Promise<ProgramResult> {
        return this.context.adb.run(['-s', this.target, 'shell', this.asRoot(command)], {
            timeoutMs,
            ownSession: true,
        });
    }

    async say(command: string): Promise<string> {
        return (await this.shell(command)).stdout;
    }

    push(from: string, to: string): Promise<ProgramResult> {
        return this.context.adb.run(['-s', this.target, 'push', from, to], {
            timeoutMs: COMMAND_MS,
            ownSession: true,
        });
    }

    /** Throws when the phone has no such partition. */
    async place(name: string): Promise<Place> {
        return parsePlace(name, await this.say(where(name)));
    }

    private async piece(device: string, block: number, skip: number, count: number): Promise<Uint8Array> {
        const wanted = block * count;
        const command = `dd if=/dev/block/${device} bs=${block} skip=${skip} count=${count} 2>/dev/null`;
        await this.context.adb.run(['-s', this.target, 'exec-out', this.asRoot(command)], {
            timeoutMs: COMMAND_MS,
            stdoutPath: this.file,
            // The phone decides how much it sends.
            maxFileBytes: wanted * 2,
        });
        const read = new Uint8Array(readFileSync(this.file));
        if (read.length === wanted) return read;
        throw new InstallError(
            fmt(_('only {size} of {bytes} bytes arrived'), { size: read.length, bytes: wanted }),
        );
    }

    async ends({ disk, diskSize, sectorSize }: Place): Promise<DiskEnds> {
        const sectors = diskSize / sectorSize;
        const count = DISK_END_BYTES / sectorSize;
        if (!Number.isInteger(sectors) || sectors < count * 2) {
            throw new InstallError(_('the phone does not say how its storage is divided'));
        }
        return {
            sectorSize,
            sectors,
            head: await this.piece(disk, sectorSize, 0, count),
            tail: await this.piece(disk, sectorSize, sectors - count, count),
        };
    }

    async ext4(device: string): Promise<Ext4Facts | undefined> {
        return readExt4(await this.piece(device, EXT4_HEAD_BYTES, 0, 1));
    }

    /** The smallest size `resize2fs` names, in bytes. With -P it opens the file system for reading. */
    async smallest(device: string, { blockSize }: Ext4Facts): Promise<number | undefined> {
        const said = await this.say(`resize2fs -P /dev/block/${device} 2>/dev/null`);
        const blocks = /:\s*(\d{1,15})\s*$/m.exec(said)?.[1];
        return blocks === undefined ? undefined : Number(blocks) * blockSize;
    }
}

/** Throws when the kernel has another partition there than the table names: it read an older table. */
export function requireSamePlace(table: PartitionTable, name: string, place: Place): void {
    const own = partitionNamed(table, name);
    if (
        own?.number === place.number &&
        own.first * table.sectorSize === place.start &&
        partitionBytes(table, own) === place.size
    ) {
        return;
    }
    throw new InstallError(
        _('the phone still works with another partition table than the one on its storage; restart it first'),
    );
}
