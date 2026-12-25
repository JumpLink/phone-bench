// Reads the files of an EROFS image, the form of driver partitions since about Android 13.
//
// The layout is in the kernel's fs/erofs/erofs_fs.h. Read are plain files and those with LZ4 in single
// blocks, as LineageOS builds them. Larger clusters, LZMA, Zstandard, fragments and shared chunks are not
// read: such a file gets no content, and its size is known all the same.

import {
    type DriverFile,
    type Entry,
    type ImageSource,
    type Inode,
    PIECE,
    damaged,
    kindOf,
    long,
    nameOf,
    viewOf,
    walk,
} from './image.js';
import { unpackLz4 } from './lz4.js';

const SUPER = 1024;
const MAGIC = 0xe0f5e1e2;
/** Later features change where things are. */
const KNOWN_FEATURES = 0xff;
/** Parts of files that several files share. */
const DEDUPED = 0x40;
const PLAIN = 0;
const FULL_INDEX = 1;
const INLINE = 2;
const COMPACT_INDEX = 3;
const COMPACT_TWO_BYTES = 1;
/** What a cluster of a packed file is: its start as plain or packed data, or the middle of one. */
const HEAD_PLAIN = 0;
const HEAD_PACKED = 1;
const MIDDLE = 2;

interface Head {
    /** Where its content starts in the file. */
    readonly start: number;
    readonly packed: boolean;
    readonly block: number;
}

export function isErofs(image: ImageSource): boolean {
    return image.bytes > 2 * SUPER && viewOf(image.read(SUPER, 4)).getUint32(0, true) === MAGIC;
}

function entriesOf(content: Uint8Array, block: number): Entry[] {
    const entries: Entry[] = [];
    for (let from = 0; from < content.length; from += block) {
        const part = content.subarray(from, from + block);
        const view = viewOf(part);
        if (part.length < 12) throw damaged();
        const names = view.getUint16(8, true);
        if (names < 12 || names % 12 !== 0 || names > part.length) throw damaged();
        for (let at = 0; at < names; at += 12) {
            const start = view.getUint16(at + 8, true);
            const end = at + 12 < names ? view.getUint16(at + 20, true) : part.length;
            if (start < names || end < start || end > part.length) throw damaged();
            entries.push([nameOf(part.subarray(start, end)), long(view, at)]);
        }
    }
    return entries;
}

/** The clusters that start something, from an index of 8 bytes each. */
function fullHeads(index: Uint8Array, clusters: number, block: number): Head[] {
    const view = viewOf(index);
    const heads: Head[] = [];
    for (let cluster = 0; cluster < clusters; cluster += 1) {
        const type = view.getUint16(cluster * 8, true) & 3;
        if (type === MIDDLE) continue;
        if (type !== HEAD_PLAIN && type !== HEAD_PACKED) throw damaged();
        heads.push({
            start: cluster * block + view.getUint16(cluster * 8 + 2, true),
            packed: type === HEAD_PACKED,
            block: view.getUint32(cluster * 8 + 4, true),
        });
    }
    return heads;
}

/**
 * The same from the short index. It comes in packs: 2 clusters in 8 bytes, or 16 in 32. A pack ends with the
 * block before its first start; each start in it takes the next block.
 */
function compactHeads(index: Uint8Array, at: number, clusters: number, twoBytes: boolean): Head[] {
    const view = viewOf(index);
    const heads: Head[] = [];
    // The large packs begin where 32 bytes are aligned in the image.
    const before = ((32 - (at % 32)) / 4) & 7;
    const large = twoBytes && before < clusters ? Math.floor((clusters - before) / 16) * 16 : 0;
    let offset = 0;
    let cluster = 0;
    while (cluster < clusters) {
        const isLarge = cluster >= before && cluster < before + large;
        const count = isLarge ? 16 : 2;
        const bytes = isLarge ? 32 : 8;
        const bits = ((bytes - 4) * 8) / count;
        let block = view.getUint32(offset + bytes - 4, true);
        for (let one = 0; one < count && cluster < clusters; one += 1, cluster += 1) {
            const bit = one * bits;
            const value = view.getUint32(offset + (bit >> 3), true) >>> (bit & 7);
            const type = (value >> 12) & 3;
            if (type === MIDDLE) continue;
            if (type !== HEAD_PLAIN && type !== HEAD_PACKED) throw damaged();
            block += 1;
            heads.push({ start: cluster * 4096 + (value & 4095), packed: type === HEAD_PACKED, block });
        }
        offset += bytes;
    }
    return heads;
}

export function readErofs(image: ImageSource): DriverFile[] {
    const head = viewOf(image.read(SUPER, 128));
    const scale = head.getUint8(12);
    if (scale < 9 || scale > 16) throw damaged();
    const block = 2 ** scale;
    const features = head.getUint32(80, true);
    if ((features & ~KNOWN_FEATURES) !== 0) throw damaged();
    const inodes = head.getUint32(40, true) * block;

    function* plain(from: number, bytes: number): Generator<Uint8Array> {
        for (let at = 0; at < bytes; at += PIECE) yield image.read(from + at, Math.min(PIECE, bytes - at));
    }

    function* packed(heads: readonly Head[], bytes: number): Generator<Uint8Array> {
        if (heads[0]?.start !== 0) throw damaged();
        for (const [number, { start, packed: isPacked, block: place }] of heads.entries()) {
            const end = Math.min(heads[number + 1]?.start ?? bytes, bytes);
            if (end < start || end - start > PIECE * 4) throw damaged();
            const from = image.read(place * block, block);
            if (!isPacked) {
                if (end - start > block) throw damaged();
                yield from.subarray(0, end - start);
                continue;
            }
            // The packed data sits at the end of its block, after zeros.
            const first = from.findIndex((byte) => byte !== 0);
            if (first === -1) throw damaged();
            const to = new Uint8Array(end - start);
            unpackLz4(from.subarray(first), to);
            yield to;
        }
    }

    /** The content of a packed file, or nothing when it is packed in a form the bench does not read. */
    const packedContent = (after: number, bytes: number, layout: number): Inode['content'] => {
        const map = Math.ceil(after / 8) * 8;
        const header = viewOf(image.read(map, 8));
        const advise = header.getUint16(4, true);
        const other = header.getUint8(6) !== 0 || header.getUint8(7) !== 0;
        const twoBytes = layout === COMPACT_INDEX && advise === COMPACT_TWO_BYTES;
        if (other || block !== 4096 || (features & DEDUPED) !== 0 || (advise !== 0 && !twoBytes)) {
            return undefined;
        }
        return () => {
            const clusters = Math.ceil(bytes / block);
            if (layout === FULL_INDEX) {
                return packed(fullHeads(image.read(map + 16, clusters * 8), clusters, block), bytes);
            }
            const at = map + 8;
            // The last pack is whole on the disk, but it may end at the end of the image.
            const length = Math.min(clusters * 4 + 32, image.bytes - at);
            return packed(compactHeads(image.read(at, length), at, clusters, twoBytes), bytes);
        };
    };

    const open = (number: number): Inode => {
        const at = inodes + number * 32;
        const short = viewOf(image.read(at, 32));
        const format = short.getUint16(0, true);
        const isLong = (format & 1) === 1;
        const layout = (format >> 1) & 7;
        const attributes = short.getUint16(2, true);
        const kind = kindOf(short.getUint16(4, true));
        const bytes = isLong ? long(short, 8) : short.getUint32(8, true);
        const place = short.getUint32(16, true) * block;
        const after = at + (isLong ? 64 : 32) + (attributes === 0 ? 0 : 12 + 4 * (attributes - 1));
        if (kind === 'other') return { kind, bytes };
        if (bytes === 0) return { kind, bytes, content: () => [] };
        if (layout === PLAIN) return { kind, bytes, content: () => plain(place, bytes) };
        if (layout === INLINE) {
            // The last block sits right behind the inode.
            const whole = Math.floor((bytes - 1) / block) * block;
            return {
                kind,
                bytes,
                content: function* () {
                    yield* plain(place, whole);
                    yield image.read(after, bytes - whole);
                },
            };
        }
        if (layout !== FULL_INDEX && layout !== COMPACT_INDEX) return { kind, bytes };
        return { kind, bytes, content: packedContent(after, bytes, layout) };
    };
    return walk(head.getUint16(14, true), open, (content) => entriesOf(content, block));
}
