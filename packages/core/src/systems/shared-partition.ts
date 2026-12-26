// The partition for the folders two systems share: what room the phone has for it, and what a cut would make.
//
// `linux` gives the room: its file system gets smaller, and `shared` takes the end of its partition. The bench only
// shows this so far. The way it will go is in docs/shared-partition.md.

import { UsageError } from '../errors.js';
import { _, fmt } from '../i18n.js';
import { InstallError } from './errors.js';
import { cutPartition, partitionBytes, partitionNamed } from './partition-table.js';
import type { DiskEnds, PartitionTable } from './partition-table.js';

export const LINUX_PARTITION = 'linux';
export const SHARED_PARTITION = 'shared';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
/** What Linux keeps free, so that it can still update itself. */
export const LINUX_RESERVE = 4 * GIB;
const SMALLEST = GIB;

/** Models where a person has made the partition by hand. */
const TRIED: readonly string[] = ['apollon'];
export const partitionTried = (codename: string): boolean => TRIED.includes(codename);

/** A size as a person types it: whole GiB or MiB. */
export function partitionSize(given: string): number {
    const [, digits, unit = ''] = /^(\d{1,7})\s*([GM])(?:iB)?$/i.exec(given.trim()) ?? [];
    const bytes = Number(digits) * (unit.toUpperCase() === 'G' ? GIB : MIB);
    if (bytes >= SMALLEST) return bytes;
    throw new UsageError(_('give the size as a whole number with G or M, for example 20G, and at least 1G'));
}

/** The size of a partition in the largest unit that does not make it 0. */
export function partitionSizeText(bytes: number): string {
    if (bytes >= GIB) return `${(bytes / GIB).toFixed(1)} GiB`;
    if (bytes >= MIB) return `${Number((bytes / MIB).toFixed(1))} MiB`;
    return `${Math.ceil(bytes / 1024)} KiB`;
}

/** What an ext4 file system says about itself. */
export interface Ext4Facts {
    readonly blockSize: number;
    readonly bytes: number;
    readonly used: number;
}

/** Up to here a file system tells its size: the superblock starts at 1024 and has 1024 bytes. */
export const EXT4_HEAD_BYTES = 4096;

/** Linux, `Documentation/filesystems/ext4/super.rst`. Undefined when this is no ext4, such as an encrypted one. */
export function readExt4(head: Uint8Array): Ext4Facts | undefined {
    if (head.length < 2048) return undefined;
    const view = new DataView(head.buffer, head.byteOffset + 1024, 1024);
    const shift = view.getUint32(0x18, true);
    // Extents tell it from ext2 and ext3.
    if (view.getUint16(0x38, true) !== 0xef53 || (view.getUint32(0x60, true) & 0x40) === 0 || shift > 6) {
        return undefined;
    }
    const large = (view.getUint32(0x60, true) & 0x80) !== 0;
    const count = (low: number, high: number): number =>
        view.getUint32(low, true) + (large ? view.getUint32(high, true) * 2 ** 32 : 0);
    const blockSize = 1024 << shift;
    const [blocks, free] = [count(0x4, 0x150), count(0xc, 0x158)];
    if (blocks === 0 || free > blocks) return undefined;
    return { blockSize, bytes: blocks * blockSize, used: (blocks - free) * blockSize };
}

export interface RoomFacts {
    readonly ends: DiskEnds;
    readonly table: PartitionTable;
    readonly linux: Ext4Facts;
    /** The smallest size of its file system that `resize2fs` names; undefined when it gave no answer. */
    readonly minimum?: number;
}

export interface LinuxRoom {
    /** Of the partition. */
    readonly bytes: number;
    /** What its file system uses. */
    readonly used: number;
    readonly minimum?: number;
    /** The largest `shared` that leaves Linux its reserve; 0 when there is no room for one. */
    readonly largestShared: number;
}

function linuxIn(table: PartitionTable): { readonly number: number; readonly bytes: number } {
    const partition = partitionNamed(table, LINUX_PARTITION);
    if (partition !== undefined) return { number: partition.number, bytes: partitionBytes(table, partition) };
    throw new InstallError(
        fmt(_('the phone has no partition with the name "{name}"'), { name: LINUX_PARTITION }),
    );
}

/** How much of its partition Linux can give. */
export function linuxRoom({ table, linux, minimum }: Omit<RoomFacts, 'ends'>): LinuxRoom {
    const { bytes } = linuxIn(table);
    if (linux.bytes > bytes) {
        throw new InstallError(
            _('the file system of Linux is larger than its partition; something went wrong there before'),
        );
    }
    const keeps = Math.max(linux.used, minimum ?? 0) + LINUX_RESERVE;
    // One MiB for the start of the new partition, which is rounded down.
    const largest = Math.floor((bytes - keeps) / MIB - 1) * MIB;
    return {
        bytes,
        used: linux.used,
        ...(minimum !== undefined && { minimum }),
        largestShared: largest < SMALLEST ? 0 : largest,
    };
}

export interface PlannedPartition {
    readonly number: number;
    readonly name: string;
    readonly first: number;
    readonly last: number;
    readonly bytes: number;
}

export interface SharedPartitionPlan {
    readonly linux: PlannedPartition;
    readonly shared: PlannedPartition;
    /** What the file system of Linux gets smaller to: whole blocks inside the new partition. */
    readonly linuxBlocks: number;
}

/** The two partitions after the cut. The whole new table is made and checked for it. */
export function planSharedPartition(facts: RoomFacts, bytes: number, guid: string): SharedPartitionPlan {
    const { ends, linux } = facts;
    const { largestShared } = linuxRoom(facts);
    const { table, number, added } = cutPartition(ends, {
        from: LINUX_PARTITION,
        name: SHARED_PARTITION,
        guid,
        // Too large a size may not fit into the partition at all; the answer below says what does.
        bytes: Math.min(bytes, largestShared || MIB),
    });
    if (bytes > largestShared) {
        throw new InstallError(
            largestShared === 0
                ? _('Linux has no room to give: it has to keep what it uses and some free space.')
                : fmt(_('Linux can give {largest} at the most, not {wanted}'), {
                      largest: partitionSizeText(largestShared),
                      wanted: partitionSizeText(bytes),
                  }),
        );
    }
    const planned = (wanted: number): PlannedPartition => {
        const found = table.partitions.find((partition) => partition.number === wanted);
        if (found === undefined) throw new Error('the new table lost a partition');
        const { name, first, last } = found;
        return { number: wanted, name, first, last, bytes: partitionBytes(table, found) };
    };
    const smaller = planned(number);
    return {
        linux: smaller,
        shared: planned(added),
        linuxBlocks: Math.floor(smaller.bytes / linux.blockSize),
    };
}
