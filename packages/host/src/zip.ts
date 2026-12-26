// One member of a ZIP archive, read over range requests.
//
// WHY THE ARCHIVE IS NOT DOWNLOADED. Apple's iBSS DFU image lives inside a
// 590 MiB firmware archive, and the member is 154 KiB. Downloading the
// whole thing to get the member would be absurd, so the archive is read
// apart: the central directory at its end says where the member is, and
// only the member's bytes are fetched.
//
// THE CHECKS. The member's CRC-32 from the central directory must match
// the bytes that came, and the uncompressed size must match too. A cut
// deflate stream returns what it has instead of failing, so the end of the
// stream has to be checked separately — the CRC alone would not catch it.

import { BenchError, concatBytes } from '@phone-bench/core';
import { inflateRawSync } from 'node:zlib';

/** The reader a ZIP is read with: an inclusive byte range of the archive. */
export type RangeReader = (start: number, end: number) => Promise<Uint8Array>;

/** The error a broken archive raises. */
export class ArchiveError extends BenchError {}

/** One entry of a ZIP's central directory. */
export interface ZipEntry {
    readonly name: string;
    /** The uncompressed size. */
    readonly size: number;
}

/** The signature of a ZIP's end-of-central-directory record. */
const EOCD_SIGNATURE = 0x06054b50;

/** The signature of a central directory entry. */
const CENTRAL_SIGNATURE = 0x02014b50;

/** The signature of a local file header. */
const LOCAL_SIGNATURE = 0x04034b50;

/** One central-directory entry, as far as the bench reads it. */
interface CentralEntry extends ZipEntry {
    readonly method: number;
    readonly crc: number;
    readonly packedSize: number;
    readonly headerOffset: number;
}

/** The end-of-central-directory record, as the archive holds it. */
interface Eocd {
    /** The offset of the central directory. */
    readonly directoryOffset: number;
    /** The size of the central directory. */
    readonly directorySize: number;
}

/**
 * Finds the end-of-central-directory record in the tail of the archive.
 *
 * The record is the last 22 bytes unless the archive carries a comment, and
 * the comment's length is in the record — so the search walks BACKWARD
 * from the end until the signature appears.
 */
function findEocd(tail: Uint8Array): Eocd | undefined {
    const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
    for (let offset = tail.length - 22; offset >= 0; offset--) {
        if (view.getUint32(offset, true) !== EOCD_SIGNATURE) continue;
        const commentLength = view.getUint16(offset + 20, true);
        // The record must sit exactly `commentLength` bytes before the end.
        if (offset + 22 + commentLength !== tail.length) continue;
        return {
            directoryOffset: view.getUint32(offset + 16, true),
            directorySize: view.getUint32(offset + 12, true),
        };
    }
    return undefined;
}

/** The entries of the archive's central directory. */
async function centralEntries(read: RangeReader, total: number): Promise<CentralEntry[]> {
    if (total < 22) {
        throw new ArchiveError('the archive is too small to be a ZIP');
    }
    const tail = await read(Math.max(0, total - 22 - 0xffff), total - 1);
    const eocd = findEocd(tail);
    if (eocd === undefined) {
        throw new ArchiveError('the archive has no plain ZIP directory at its end');
    }
    const directory = await read(eocd.directoryOffset, eocd.directoryOffset + eocd.directorySize - 1);
    const view = new DataView(directory.buffer, directory.byteOffset, directory.byteLength);
    const decoder = new TextDecoder('utf-8');
    const entries: CentralEntry[] = [];
    let position = 0;
    while (position + 46 <= directory.length) {
        if (view.getUint32(position, true) !== CENTRAL_SIGNATURE) break;
        const nameLength = view.getUint16(position + 28, true);
        const extraLength = view.getUint16(position + 30, true);
        const commentLength = view.getUint16(position + 32, true);
        entries.push({
            name: decoder.decode(directory.subarray(position + 46, position + 46 + nameLength)),
            method: view.getUint16(position + 10, true),
            crc: view.getUint32(position + 16, true),
            packedSize: view.getUint32(position + 20, true),
            size: view.getUint32(position + 24, true),
            headerOffset: view.getUint32(position + 42, true),
        });
        position += 46 + nameLength + extraLength + commentLength;
    }
    return entries;
}

/** The names and uncompressed sizes of every entry, without reading their data. */
export async function zipEntries(read: RangeReader, total: number): Promise<ZipEntry[]> {
    return (await centralEntries(read, total)).map((entry) => ({ name: entry.name, size: entry.size }));
}

/** Where the packed bytes of a member are. */
interface MemberPlace {
    readonly entry: CentralEntry;
    readonly start: number;
}

async function findMember(read: RangeReader, total: number, member: string): Promise<MemberPlace> {
    const entry = (await centralEntries(read, total)).find((candidate) => candidate.name === member);
    if (entry === undefined) {
        throw new ArchiveError(`the archive has no entry ${member}`);
    }
    // The local header says how much the name and the extra field
    // are; the data starts after them.
    const local = await read(entry.headerOffset, entry.headerOffset + 29);
    const localView = new DataView(local.buffer, local.byteOffset, local.byteLength);
    if (localView.getUint32(0, true) !== LOCAL_SIGNATURE) {
        throw new ArchiveError(`the ZIP entry ${member} has no local header`);
    }
    const localNameLength = localView.getUint16(26, true);
    const localExtraLength = localView.getUint16(28, true);
    return { entry, start: entry.headerOffset + 30 + localNameLength + localExtraLength };
}

/** What a caller needs to stream a member out of an archive on disk. */
export async function locateZipMember(
    read: RangeReader,
    total: number,
    member: string,
): Promise<{ readonly start: number; readonly size: number; readonly deflated: boolean }> {
    const { entry, start } = await findMember(read, total, member);
    if ([entry.size, entry.packedSize, entry.headerOffset].includes(0xffffffff)) {
        throw new ArchiveError(`the ZIP entry ${member} is larger than 4 GB`);
    }
    if (entry.method !== 0 && entry.method !== 8) {
        throw new ArchiveError(`the ZIP entry ${member} uses compression method ${entry.method}`);
    }
    return { start, size: entry.size, deflated: entry.method === 8 };
}

/**
 * Reads one member of a ZIP archive.
 *
 * The member's name is matched exactly, and the bytes are checked against
 * the CRC-32 and the size the central directory holds. A member of more than
 * `largest` bytes, packed or not, is refused before it is read.
 */
export async function zipMember(
    read: RangeReader,
    total: number,
    member: string,
    largest = Number.POSITIVE_INFINITY,
): Promise<Uint8Array> {
    const { entry, start } = await findMember(read, total, member);
    if (entry.size > largest || entry.packedSize > largest) {
        throw new ArchiveError(`the ZIP entry ${member} is larger than ${largest} bytes`);
    }
    const packed = await read(start, start + entry.packedSize - 1);
    let data: Uint8Array;
    if (entry.method === 8) {
        data = inflate(packed, entry);
    } else if (entry.method === 0) {
        data = packed;
    } else {
        throw new ArchiveError(`the ZIP entry ${member} uses compression method ${entry.method}`);
    }
    if (data.length !== entry.size) {
        throw new ArchiveError(`the ZIP entry ${member} arrived incomplete`);
    }
    if (crc32(data) !== entry.crc) {
        throw new ArchiveError(`the ZIP entry ${member} arrived incomplete`);
    }
    return data;
}

/** Stops at the size the directory names: a few packed bytes can become more than the memory holds. */
function inflate(packed: Uint8Array, { name, size }: CentralEntry): Uint8Array {
    try {
        return new Uint8Array(inflateRawSync(packed, { maxOutputLength: Math.max(size, 1) }));
    } catch (error) {
        if ((error as { code?: unknown }).code !== 'ERR_BUFFER_TOO_LARGE') throw error;
        throw new ArchiveError(`the ZIP entry ${name} is larger than the archive says`);
    }
}

/** Writes an archive with the members as they are, not packed. For small ones: all of it is in memory. */
export function makeZip(members: ReadonlyMap<string, Uint8Array>): Uint8Array {
    const parts: Uint8Array[] = [];
    const directory: Uint8Array[] = [];
    let at = 0;
    for (const [name, data] of members) {
        const label = new TextEncoder().encode(name);
        const crc = crc32(data);
        const header = (signature: number, length: number, fields: number): Uint8Array => {
            const bytes = new Uint8Array(length + label.length);
            const view = new DataView(bytes.buffer);
            view.setUint32(0, signature, true);
            // Version 1.0 on both sides, no flags, method "stored", 1980-01-01.
            view.setUint16(fields, 10, true);
            view.setUint16(fields + 8, (1 << 5) | 1, true);
            view.setUint32(fields + 10, crc, true);
            view.setUint32(fields + 14, data.length, true);
            view.setUint32(fields + 18, data.length, true);
            view.setUint16(fields + 22, label.length, true);
            bytes.set(label, length);
            return bytes;
        };
        const entry = header(CENTRAL_SIGNATURE, 46, 6);
        const view = new DataView(entry.buffer);
        view.setUint16(4, 10, true);
        view.setUint32(42, at, true);
        directory.push(entry);
        const local = header(LOCAL_SIGNATURE, 30, 4);
        parts.push(local, data);
        at += local.length + data.length;
    }
    const end = new Uint8Array(22);
    const view = new DataView(end.buffer);
    view.setUint32(0, EOCD_SIGNATURE, true);
    view.setUint16(8, directory.length, true);
    view.setUint16(10, directory.length, true);
    view.setUint32(
        12,
        directory.reduce((sum, { length }) => sum + length, 0),
        true,
    );
    view.setUint32(16, at, true);
    return concatBytes(...parts, ...directory, end);
}

/** The CRC-32 of a byte array, as the ZIP holds it. */
export function crc32(data: Uint8Array): number {
    let crc = 0xffffffff;
    for (const byte of data) {
        crc = (crc >>> 8) ^ (CRC_TABLE[(crc ^ byte) & 0xff] as number);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

/** The CRC-32 table. */
const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let value = i;
        for (let bit = 0; bit < 8; bit++) {
            value = (value & 1) !== 0 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
        }
        table[i] = value >>> 0;
    }
    return table;
})();
