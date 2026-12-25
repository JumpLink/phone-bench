// Reads the files of an ext4 image, as makers used it for the drivers until about Android 12.
//
// The layout is in the kernel's Documentation/filesystems/ext4. Read are the extents Android uses, not the
// older block maps; a file in another form gets no content.

import {
    type DriverFile,
    type Entry,
    type ImageSource,
    type Inode,
    PIECE,
    damaged,
    kindOf,
    nameOf,
    viewOf,
    walk,
} from './image.js';

const SUPER = 1024;
const ROOT = 2;
const HAS_64_BIT = 0x80;
const USES_EXTENTS = 0x80000;
const INLINE = 0x10000000;
const ENCRYPTED = 0x800;
const EXTENT_MAGIC = 0xf30a;
const MOST_EXTENTS = 100_000;
/** A longer extent is reserved and not written: it reads as zeros. */
const WRITTEN = 32768;

export function isExt4(image: ImageSource): boolean {
    return image.bytes > 2 * SUPER && viewOf(image.read(SUPER + 56, 2)).getUint16(0, true) === 0xef53;
}

interface Extent {
    readonly first: number;
    readonly count: number;
    /** The block in the image; missing for one that reads as zeros. */
    readonly block?: number;
}

function entriesOf(content: Uint8Array): Entry[] {
    const view = viewOf(content);
    const entries: Entry[] = [];
    let at = 0;
    while (at + 8 <= content.length) {
        const inode = view.getUint32(at, true);
        const length = view.getUint16(at + 4, true);
        const name = content[at + 6] ?? 0;
        if (length < 8 || at + length > content.length || 8 + name > length) throw damaged();
        if (inode !== 0) entries.push([nameOf(content.subarray(at + 8, at + 8 + name)), inode]);
        at += length;
    }
    return entries;
}

export function readExt4(image: ImageSource): DriverFile[] {
    const head = viewOf(image.read(SUPER, SUPER));
    const scale = head.getUint32(24, true);
    if (scale > 6) throw damaged();
    const block = 1024 << scale;
    const perGroup = head.getUint32(40, true);
    const inodeBytes = head.getUint32(76, true) === 0 ? 128 : head.getUint16(88, true);
    const wide = (head.getUint32(96, true) & HAS_64_BIT) !== 0;
    const groupBytes = wide ? head.getUint16(254, true) : 32;
    if (perGroup === 0 || inodeBytes < 128 || groupBytes < 32) throw damaged();
    const groups = (head.getUint32(20, true) + 1) * block;

    const extentsOf = (map: Uint8Array): Extent[] => {
        const extents: Extent[] = [];
        let nodes = 0;
        const enter = (node: Uint8Array, above: number): void => {
            const view = viewOf(node);
            const count = view.getUint16(2, true);
            const depth = view.getUint16(6, true);
            nodes += 1;
            if (view.getUint16(0, true) !== EXTENT_MAGIC || 12 + count * 12 > node.length) throw damaged();
            // Each step down is one less, so a made-up tree cannot lead in a circle.
            if (depth >= above || nodes > MOST_EXTENTS) throw damaged();
            for (let at = 12; at < 12 + count * 12; at += 12) {
                if (depth > 0) {
                    const place = view.getUint16(at + 8, true) * 2 ** 32 + view.getUint32(at + 4, true);
                    enter(image.read(place * block, block), depth);
                    continue;
                }
                if (extents.length >= MOST_EXTENTS) throw damaged();
                const length = view.getUint16(at + 4, true);
                const first = view.getUint32(at, true);
                extents.push(
                    length > WRITTEN
                        ? { first, count: length - WRITTEN }
                        : {
                              first,
                              count: length,
                              block: view.getUint16(at + 6, true) * 2 ** 32 + view.getUint32(at + 8, true),
                          },
                );
            }
        };
        enter(map, 6);
        return extents.sort((a, b) => a.first - b.first);
    };

    function* content(map: Uint8Array, bytes: number): Generator<Uint8Array> {
        let at = 0;
        const zeros = function* (until: number): Generator<Uint8Array> {
            while (at < until) {
                const piece = new Uint8Array(Math.min(PIECE, until - at));
                at += piece.length;
                yield piece;
            }
        };
        for (const extent of extentsOf(map)) {
            const start = extent.first * block;
            if (start < at) throw damaged();
            yield* zeros(Math.min(start, bytes));
            const end = Math.min(start + extent.count * block, bytes);
            if (extent.block === undefined) yield* zeros(end);
            else {
                const place = extent.block * block - start;
                while (at < end) {
                    const piece = image.read(place + at, Math.min(PIECE, end - at));
                    at += piece.length;
                    yield piece;
                }
            }
        }
        yield* zeros(bytes);
    }

    const open = (number: number): Inode => {
        if (number < 1) throw damaged();
        const group = viewOf(
            image.read(groups + Math.floor((number - 1) / perGroup) * groupBytes, groupBytes),
        );
        const table = group.getUint32(8, true) + (groupBytes >= 64 ? group.getUint32(40, true) * 2 ** 32 : 0);
        const inode = image.read(table * block + ((number - 1) % perGroup) * inodeBytes, 128);
        const view = viewOf(inode);
        const kind = kindOf(view.getUint16(0, true));
        const bytes = view.getUint32(4, true) + view.getUint32(108, true) * 2 ** 32;
        const flags = view.getUint32(32, true);
        // A copy: the inode is a view of a larger piece of the image, and the map stays for long.
        const map = inode.slice(40, 100);
        // A short link sits where the map would be.
        if (kind === 'link' && bytes < 60 && (flags & USES_EXTENTS) === 0) {
            return { kind, bytes, content: () => [map.slice(0, bytes)] };
        }
        const readable = (flags & USES_EXTENTS) !== 0 && (flags & (INLINE | ENCRYPTED)) === 0;
        return { kind, bytes, ...(readable ? { content: () => content(map, bytes) } : {}) };
    };
    return walk(ROOT, open, entriesOf);
}
