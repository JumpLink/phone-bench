// The partition for the folders two systems share: what room the phone has for it, and what a cut would make.
//
// `linux` gives the room: its file system gets smaller, and `shared` takes the end of its partition. The way it goes
// is in docs/shared-partition.md.

import { UsageError } from '../errors.js';
import { _, fmt } from '../i18n.js';
import { InstallError } from './errors.js';
import { cutPartition, joinPartitions, partitionBytes, partitionNamed } from './partition-table.js';
import type { DiskEnds, PartitionTable } from './partition-table.js';
import type { PhoneModel } from './types.js';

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

/** The only models the bench writes a partition table on. */
export function requireTried(model: PhoneModel): void {
    const problem = untriedProblem(model);
    if (problem !== undefined) throw new InstallError(problem);
}

/** Why the bench writes no partition table on this model, or undefined when it does. */
export const untriedProblem = ({ codename, vendor, name }: PhoneModel): string | undefined =>
    partitionTried(codename)
        ? undefined
        : fmt(
              _(
                  'nobody has made such a partition on a {phone} yet. A mistake in the partition table can cost the phone, so the bench writes it only on models where a person has tried it.',
              ),
              { phone: `${vendor} ${name}` },
          );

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
    /** The new table. */
    readonly ends: DiskEnds;
}

/** The two partitions after the cut. The whole new table is made and checked for it. */
export function planSharedPartition(facts: RoomFacts, bytes: number, guid: string): SharedPartitionPlan {
    const { ends, linux } = facts;
    const { largestShared } = linuxRoom(facts);
    const {
        ends: made,
        table,
        number,
        added,
    } = cutPartition(ends, {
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
    const smaller = plannedPartition(table, number);
    return {
        linux: smaller,
        shared: plannedPartition(table, added),
        linuxBlocks: Math.floor(smaller.bytes / linux.blockSize),
        ends: made,
    };
}

function plannedPartition(table: PartitionTable, number: number): PlannedPartition {
    const found = table.partitions.find((partition) => partition.number === number);
    if (found === undefined) throw new Error('the new table lost a partition');
    const { name, first, last } = found;
    return { number, name, first, last, bytes: partitionBytes(table, found) };
}

/** The partition of Linux after `shared` is gone, and the table for it. */
export function planWithoutShared(
    ends: DiskEnds,
): Pick<SharedPartitionPlan, 'linux' | 'ends'> & { readonly table: PartitionTable } {
    const { ends: made, table, number } = joinPartitions(ends, LINUX_PARTITION, SHARED_PARTITION);
    return { linux: plannedPartition(table, number), ends: made, table };
}

/** What a person agrees to before the bench makes the partition `shared` or takes it away. */
export interface PartitionChangePlan {
    readonly model: PhoneModel;
    readonly port: string;
    readonly change: 'make' | 'undo';
    /** The size for `shared` that was asked for. */
    readonly wanted?: number;
    /** The ends of the disk as they are, and as they will be. */
    readonly from: DiskEnds;
    readonly to: DiskEnds;
    /** Of both tables, without the partitions beside them. The same twice: only the file system grows. */
    readonly fromSha256: string;
    readonly toSha256: string;
    /** `linux` as it will be. */
    readonly linux: PlannedPartition;
    /** `shared` as it will be, or as it is before it goes. */
    readonly shared?: PlannedPartition;
    /** The file system of Linux now. */
    readonly linuxNow: Ext4Facts;
    /** What its file system gets to, in its own blocks. */
    readonly linuxBlocks: number;
    /** What lies in `shared` now and gets lost, in bytes; undefined when the bench cannot tell. */
    readonly lost?: number;
    /** A change of the table broke off, and this one ends it. */
    readonly brokeOff: boolean;
    /** The GUID `shared` gets. The job makes the same table with it. */
    readonly guid: string;
    readonly recovery: string;
    readonly recoverySha256: string;
    readonly recoveryGiven: boolean;
    readonly backedUp: boolean;
}

/** It names both tables whole: a phone or a plan that changed in between is another one. */
export const partitionConfirmation = (plan: PartitionChangePlan): string =>
    [
        plan.change === 'make'
            ? `MAKE SHARED WITH ${plan.shared?.bytes ?? 0} BYTES`
            : 'ERASE SHARED AND GIVE ITS ROOM TO LINUX',
        `LINUX ${plan.linux.bytes} BYTES`,
        `TABLE ${plan.fromSha256} TO ${plan.toSha256}`,
        `IN ${plan.recoverySha256} ON ${plan.model.codename} AT ${plan.port}`,
    ].join(' ');

export function requirePartitionConfirmation(plan: PartitionChangePlan, given: string | undefined): void {
    const confirmation = partitionConfirmation(plan);
    if (given === confirmation) return;
    throw new UsageError(
        fmt(_('this changes the phone; confirm it with exactly: {confirmation}'), { confirmation }),
    );
}
