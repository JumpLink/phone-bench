// The room on a phone for the partition `shared`. It only reads: the partition table, the size of Linux, and what a
// cut would make of them. `partition-change.ts` does the cut.

import GLib from 'gi://GLib';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

import {
    InstallError,
    LINUX_PARTITION,
    SHARED_PARTITION,
    _,
    fmt,
    linuxRoom,
    partitionBytes,
    partitionNamed,
    planSharedPartition,
    readPartitionTable,
} from '@phone-bench/core';

import type { SharedPartitionState } from './api.js';
import { withPhone, withRoot } from './partitions.js';
import { PhoneDisk, requireSamePlace } from './phone-disk.js';
import { workDirectory } from './prepare.js';
import type { SystemsContext } from './seams.js';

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
                const file = join(directory, 'piece');
                return await look(new PhoneDisk(context, phone.target, asRoot, file), bytes);
            } finally {
                rmSync(directory, { recursive: true, force: true });
            }
        }),
    );

export const notExt4 = (): string =>
    _('the file system of Linux is not ext4, or it is encrypted; the bench can only make ext4 smaller');

export const sharedExists = (): string =>
    fmt(_('the phone has a partition "{name}" already'), { name: SHARED_PARTITION });

async function look(disk: PhoneDisk, bytes: number | undefined): Promise<SharedPartitionState> {
    const place = await disk.place(LINUX_PARTITION);
    const ends = await disk.ends(place);
    const table = readPartitionTable(ends);
    requireSamePlace(table, LINUX_PARTITION, place);

    const linux = await disk.ext4(place.device);
    const exists = place.shared || partitionNamed(table, SHARED_PARTITION) !== undefined;
    const problems = [...(exists ? [sharedExists()] : []), ...(linux === undefined ? [notExt4()] : [])];
    const state = {
        sectorSize: table.sectorSize,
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
    const minimum = await disk.smallest(place.device, linux);
    const facts = { ends, table, linux, ...(minimum !== undefined && { minimum }) };
    const { largestShared, ...sizes } = linuxRoom(facts);
    // There is one already: what a second one could get is no news.
    const room = exists ? sizes : { ...sizes, largestShared };
    if (bytes === undefined) return { ...state, room };
    if (exists) throw new InstallError(problems.join(' '));
    // The GUID is for this look only; the partition gets its own when it is made.
    const { ends: _made, ...plan } = planSharedPartition(facts, bytes, GLib.uuid_string_random());
    return { ...state, room, plan };
}
