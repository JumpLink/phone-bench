// The partition table of a phone (GPT): reads both copies, checks them, and cuts one partition in two.
//
// THE CODE IN HERE DOES NOT WRITE TO A PHONE. The functions take bytes and return bytes. A mistake in a table can cost the
// phone, so a table with any fault is refused and never repaired, and a change is compared with the old bytes
// before anybody gets it.
//
// UEFI specification 2.10, chapter 5.3. A phone with UFS storage has sectors of 4096 bytes, one with eMMC 512.

import { concatBytes } from '../xiaomi/digest.js';
import { crc32 } from '../crc32.js';
import { _, fmt } from '../i18n.js';
import { InstallError } from './errors.js';

/** The first and the last bytes of a disk: each holds one copy of the table. */
export interface DiskEnds {
    readonly sectorSize: number;
    /** Of the whole disk. */
    readonly sectors: number;
    readonly head: Uint8Array;
    readonly tail: Uint8Array;
}

/** All positions count in sectors; `last` still belongs to the partition. */
export interface TablePartition {
    readonly number: number;
    readonly name: string;
    readonly type: string;
    readonly guid: string;
    readonly first: number;
    readonly last: number;
}

export interface PartitionTable {
    readonly sectorSize: number;
    readonly firstUsable: number;
    readonly lastUsable: number;
    /** How many partitions the table has room for. */
    readonly slots: number;
    /** By their number. */
    readonly partitions: readonly TablePartition[];
}

/** As much of each end as the bench reads: more than any table needs. */
export const DISK_END_BYTES = 64 * 1024;
export const LINUX_TYPE = '0FC63DAF-8483-4772-8E79-3D69D8477DE4';

const MIB = 1024 * 1024;
const HEADER = 92;
const ENTRY = 128;
const NAME_LETTERS = 36;
/** Where the header has its own checksum, and the one of the entries. */
const HEADER_SUM = 16;
const ENTRIES_SUM = 88;

const broken = (): InstallError =>
    new InstallError(
        _('the partition table of the phone is not as it should be. The bench does not touch such a table.'),
    );

const viewOf = (bytes: Uint8Array): DataView =>
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function sectorAt(view: DataView, at: number): number {
    const value = view.getBigUint64(at, true);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw broken();
    return Number(value);
}

/** The first three groups of a GUID stand in the table with their bytes turned round. */
const GUID_ORDER = [3, 2, 1, 0, 5, 4, 7, 6, 8, 9, 10, 11, 12, 13, 14, 15];

function guidText(bytes: Uint8Array): string {
    const digits = GUID_ORDER.map((at) => (bytes[at] as number).toString(16).padStart(2, '0')).join('');
    return digits.toUpperCase().replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}

function guidBytes(text: string): Uint8Array {
    const digits = text.replaceAll('-', '');
    if (!/^[0-9a-f]{32}$/i.test(digits)) throw new Error('not a GUID');
    const bytes = new Uint8Array(16);
    GUID_ORDER.forEach((at, from) => {
        bytes[at] = Number.parseInt(digits.slice(from * 2, from * 2 + 2), 16);
    });
    return bytes;
}

/** One copy: the header and the entries, as views on the bytes of the disk's end. */
interface Copy {
    readonly header: Uint8Array;
    readonly entries: Uint8Array;
}

interface Copies {
    readonly first: Copy;
    readonly second: Copy;
}

function copyAt({ sectorSize, sectors }: DiskEnds, end: Uint8Array, base: number, own: number): Copy {
    /** A piece of this end, by its place on the disk. */
    const piece = (sector: number, bytes: number): Uint8Array => {
        const at = (sector - base) * sectorSize;
        if (at < 0 || at + bytes > end.length) throw broken();
        return end.subarray(at, at + bytes);
    };
    const header = piece(own, sectorSize);
    const view = viewOf(header);
    const size = view.getUint32(12, true);
    if (
        new TextDecoder().decode(header.subarray(0, 8)) !== 'EFI PART' ||
        view.getUint32(8, true) !== 0x10000 ||
        size < HEADER ||
        size > sectorSize
    ) {
        throw broken();
    }
    const summed = header.slice(0, size);
    viewOf(summed).setUint32(HEADER_SUM, 0, true);
    const other = own === 1 ? sectors - 1 : 1;
    if (
        crc32(summed) !== view.getUint32(HEADER_SUM, true) ||
        sectorAt(view, 24) !== own ||
        sectorAt(view, 32) !== other ||
        view.getUint32(84, true) !== ENTRY
    ) {
        throw broken();
    }
    const start = sectorAt(view, 72);
    const slots = view.getUint32(80, true);
    const entries = piece(start, slots * ENTRY);
    const last = start + Math.ceil(entries.length / sectorSize) - 1;
    const inPlace =
        own === 1 ? start >= 2 && last < sectorAt(view, 40) : start > sectorAt(view, 48) && last < own;
    if (!inPlace || slots === 0 || crc32(entries) !== view.getUint32(ENTRIES_SUM, true)) throw broken();
    return { header, entries };
}

const sameBytes = (one: Uint8Array, other: Uint8Array): boolean =>
    one.length === other.length && one.every((byte, at) => byte === other[at]);

/** Both copies, after every check of the bytes. */
function copiesOf(ends: DiskEnds): Copies {
    const { sectorSize, sectors, head, tail } = ends;
    const tailSectors = tail.length / sectorSize;
    if (
        (sectorSize !== 512 && sectorSize !== 4096) ||
        !Number.isSafeInteger(sectors) ||
        !Number.isInteger(tailSectors) ||
        head.length / sectorSize + tailSectors > sectors
    ) {
        throw broken();
    }
    const first = copyAt(ends, head, 0, 1);
    const second = copyAt(ends, tail, sectors - tailSectors, sectors - 1);
    // The usable range and the GUID of the disk. The rest of the two headers says where each copy lies.
    const same = sameBytes(first.header.subarray(40, 72), second.header.subarray(40, 72));
    if (!same || !sameBytes(first.entries, second.entries)) {
        throw new InstallError(
            _(
                'the two copies of the partition table differ. The bench does not repair a table and changes nothing.',
            ),
        );
    }
    return { first, second };
}

const entryOf = (entries: Uint8Array, number: number): Uint8Array =>
    entries.subarray((number - 1) * ENTRY, number * ENTRY);

function partitionOf(entry: Uint8Array, number: number): TablePartition | undefined {
    if (entry.subarray(0, 16).every((byte) => byte === 0)) return undefined;
    const view = viewOf(entry);
    let name = '';
    for (let at = 0; at < NAME_LETTERS; at += 1) {
        const letter = view.getUint16(56 + at * 2, true);
        if (letter === 0) break;
        // The phone decides what stands here, and it goes to a terminal: only plain letters pass.
        name += letter >= 0x20 && letter < 0x7f ? String.fromCharCode(letter) : '?';
    }
    return {
        number,
        name,
        type: guidText(entry.subarray(0, 16)),
        guid: guidText(entry.subarray(16, 32)),
        first: sectorAt(view, 32),
        last: sectorAt(view, 40),
    };
}

function tableOf({ sectorSize }: DiskEnds, { header, entries }: Copy): PartitionTable {
    const view = viewOf(header);
    const [firstUsable, lastUsable] = [sectorAt(view, 40), sectorAt(view, 48)];
    const slots = entries.length / ENTRY;
    const partitions = Array.from({ length: slots }, (_unused, at) =>
        partitionOf(entryOf(entries, at + 1), at + 1),
    ).filter((partition) => partition !== undefined);
    let free = firstUsable;
    for (const { first, last } of [...partitions].sort((one, other) => one.first - other.first)) {
        if (first < free || last < first || last > lastUsable) throw broken();
        free = last + 1;
    }
    return { sectorSize, firstUsable, lastUsable, slots, partitions };
}

/** Reads the table. Throws when a checksum is wrong, the copies differ or partitions lie on each other. */
export const readPartitionTable = (ends: DiskEnds): PartitionTable => tableOf(ends, copiesOf(ends).first);

export const partitionBytes = (
    { sectorSize }: Pick<PartitionTable, 'sectorSize'>,
    { first, last }: Pick<TablePartition, 'first' | 'last'>,
): number => (last - first + 1) * sectorSize;

/** The only partition with this name; undefined when there is none. */
export function partitionNamed({ partitions }: PartitionTable, name: string): TablePartition | undefined {
    const found = partitions.filter((partition) => partition.name === name);
    if (found.length < 2) return found[0];
    throw new InstallError(fmt(_('the phone has more than one partition with the name "{name}"'), { name }));
}

export interface Cut {
    /** The name of the partition that gets smaller. */
    readonly from: string;
    /** The new one behind it. */
    readonly name: string;
    /** A fresh one. */
    readonly guid: string;
    /** At least this many; the new partition starts at a whole MiB and ends where the old one ended. */
    readonly bytes: number;
}

export interface CutTable {
    readonly ends: DiskEnds;
    readonly table: PartitionTable;
    /** Of the partition that got smaller. */
    readonly number: number;
    /** Of the new one. */
    readonly added: number;
}

/** Puts the entries into one copy and makes its checksums anew. */
function seal(end: Uint8Array, old: Copy, change: (entries: Uint8Array) => void): Uint8Array {
    const fresh = end.slice();
    const like = (piece: Uint8Array): Uint8Array => {
        const at = piece.byteOffset - end.byteOffset;
        return fresh.subarray(at, at + piece.length);
    };
    const [header, entries] = [like(old.header), like(old.entries)];
    change(entries);
    const view = viewOf(header);
    view.setUint32(ENTRIES_SUM, crc32(entries), true);
    view.setUint32(HEADER_SUM, 0, true);
    view.setUint32(HEADER_SUM, crc32(header.subarray(0, view.getUint32(12, true))), true);
    return fresh;
}

/** A piece of the entries that a change may touch. */
interface Touched {
    readonly number: number;
    readonly from: number;
    readonly bytes: number;
}
const END_OF = (number: number): Touched => ({ number, from: 40, bytes: 8 });
const WHOLE = (number: number): Touched => ({ number, from: 0, bytes: ENTRY });

/** Throws when anything changed but the pieces that were meant and the checksums. */
function requireOnly(end: Uint8Array, fresh: Uint8Array, old: Copy, touched: readonly Touched[]): void {
    const back = fresh.slice();
    const restore = (piece: Uint8Array, from: number, length: number): void => {
        const at = piece.byteOffset - end.byteOffset + from;
        back.set(end.subarray(at, at + length), at);
    };
    restore(old.header, HEADER_SUM, 4);
    restore(old.header, ENTRIES_SUM, 4);
    for (const { number, from, bytes } of touched) restore(old.entries, (number - 1) * ENTRY + from, bytes);
    if (!sameBytes(back, end)) throw new Error('the new partition table changes more than it should');
}

/** Makes the same change in both copies. */
function edited(
    ends: DiskEnds,
    { first, second }: Copies,
    touched: readonly Touched[],
    change: (entries: Uint8Array) => void,
): DiskEnds {
    const head = seal(ends.head, first, change);
    const tail = seal(ends.tail, second, change);
    requireOnly(ends.head, head, first, touched);
    requireOnly(ends.tail, tail, second, touched);
    return { ...ends, head, tail };
}

/** Makes one partition smaller and puts a new one of the type Linux into the room behind it. */
export function cutPartition(ends: DiskEnds, { from, name, guid, bytes }: Cut): CutTable {
    const { sectorSize } = ends;
    const copies = copiesOf(ends);
    const table = tableOf(ends, copies.first);
    if (partitionNamed(table, name) !== undefined) {
        throw new InstallError(fmt(_('the phone has a partition "{name}" already'), { name }));
    }
    const old = partitionNamed(table, from);
    if (old === undefined) {
        throw new InstallError(fmt(_('the phone has no partition with the name "{name}"'), { name: from }));
    }
    const first = (Math.floor(((old.last + 1) * sectorSize - bytes) / MIB) * MIB) / sectorSize;
    if (!(bytes > 0) || first <= old.first) {
        throw new InstallError(fmt(_('there is not enough room in the partition "{name}"'), { name: from }));
    }
    // Behind the old one: the numbers of the others stay, and Android counts on some of them.
    const used = new Set(table.partitions.map(({ number }) => number));
    let added = old.number + 1;
    while (used.has(added)) added += 1;
    if (added > table.slots) {
        throw new InstallError(_('the partition table of the phone has no room for one more partition'));
    }
    const entry = new Uint8Array(ENTRY);
    entry.set(concatBytes(guidBytes(LINUX_TYPE), guidBytes(guid)));
    const view = viewOf(entry);
    view.setBigUint64(32, BigInt(first), true);
    view.setBigUint64(40, BigInt(old.last), true);
    if (name.length > NAME_LETTERS) throw new Error('the name is too long for the table');
    for (let at = 0; at < name.length; at += 1) view.setUint16(56 + at * 2, name.charCodeAt(at), true);
    const fresh = edited(ends, copies, [END_OF(old.number), WHOLE(added)], (entries) => {
        viewOf(entryOf(entries, old.number)).setBigUint64(40, BigInt(first - 1), true);
        entryOf(entries, added).set(entry);
    });
    return { ends: fresh, table: readPartitionTable(fresh), number: old.number, added };
}

export interface JoinedTable {
    readonly ends: DiskEnds;
    readonly table: PartitionTable;
    /** Of the partition that got larger. */
    readonly number: number;
}

/** The way back from `cutPartition`: takes one partition away and gives its room to the one before it. */
export function joinPartitions(ends: DiskEnds, into: string, away: string): JoinedTable {
    const copies = copiesOf(ends);
    const table = tableOf(ends, copies.first);
    const [kept, gone] = [into, away].map((name) => {
        const found = partitionNamed(table, name);
        if (found !== undefined) return found;
        throw new InstallError(fmt(_('the phone has no partition with the name "{name}"'), { name }));
    }) as [TablePartition, TablePartition];
    if (gone.first !== kept.last + 1) {
        throw new InstallError(
            fmt(_('the partition "{away}" does not lie right behind "{into}", so its room cannot go back'), {
                away,
                into,
            }),
        );
    }
    const fresh = edited(ends, copies, [END_OF(kept.number), WHOLE(gone.number)], (entries) => {
        viewOf(entryOf(entries, kept.number)).setBigUint64(40, BigInt(gone.last), true);
        entryOf(entries, gone.number).fill(0);
    });
    return { ends: fresh, table: readPartitionTable(fresh), number: kept.number };
}

export type DiskSide = 'head' | 'tail';

/** What an end of the disk holds besides partitions: all bytes in front of the first or behind the last. */
export function reservedBytes(ends: DiskEnds, side: DiskSide, table: PartitionTable): Uint8Array {
    const { sectorSize, sectors, head, tail } = ends;
    return side === 'head'
        ? head.subarray(0, table.firstUsable * sectorSize)
        : tail.subarray(Math.max(0, tail.length - (sectors - 1 - table.lastUsable) * sectorSize));
}

const SIDES: readonly DiskSide[] = ['head', 'tail'];

/** Whether both ends hold the same. The partitions beside the table may have changed. */
export const sameTable = (one: DiskEnds, other: DiskEnds, table: PartitionTable, sides = SIDES): boolean =>
    one.sectors === other.sectors &&
    one.sectorSize === other.sectorSize &&
    sides.every((side) => sameBytes(reservedBytes(one, side, table), reservedBytes(other, side, table)));

/** Whether the copy at one end is whole, whatever the other one is. */
export function soundCopy(ends: DiskEnds, side: DiskSide): boolean {
    const { sectorSize, sectors, head, tail } = ends;
    try {
        const copy =
            side === 'head'
                ? copyAt(ends, head, 0, 1)
                : copyAt(ends, tail, sectors - tail.length / sectorSize, sectors - 1);
        tableOf(ends, copy);
        return true;
    } catch (error) {
        if (error instanceof InstallError) return false;
        throw error;
    }
}

export interface TablePiece {
    /** Where it goes on the disk. */
    readonly sector: number;
    readonly bytes: Uint8Array;
}

/** What to write for one copy, in this order: the header comes last, so a copy is never whole too early. */
export function tablePieces(ends: DiskEnds, side: DiskSide): readonly TablePiece[] {
    const { sectorSize, sectors, head, tail } = ends;
    const copies = copiesOf(ends);
    const { header, entries } = side === 'head' ? copies.first : copies.second;
    const [end, base] = side === 'head' ? [head, 0] : [tail, sectors - tail.length / sectorSize];
    return [entries, header].map((piece) => {
        const at = piece.byteOffset - end.byteOffset;
        // Whole sectors: a table with few entries does not fill its last one.
        const bytes = end.subarray(at, at + Math.ceil(piece.length / sectorSize) * sectorSize);
        return { sector: base + at / sectorSize, bytes };
    });
}
