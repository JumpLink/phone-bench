// Reads the files of a FAT image: Qualcomm phones keep the firmware of their DSPs and of Bluetooth in one.
//
// After "FAT32 File System Specification" 1.03 of Microsoft, which covers FAT12 and FAT16 too.

import type { DriverFile, Entry, ImageSource, Inode } from './image.js';
import { LARGEST_DIRECTORY, damaged, nameOf, viewOf, walk } from './image.js';

const ENTRY = 32;
/** A long name has 255 letters, in parts of 13. */
const LONGEST_NAME = 260;
const [LABEL, DIRECTORY, LONG] = [0x08, 0x10, 0x0f];

interface Layout {
    readonly clusterBytes: number;
    /** Where cluster 2 is, the first one. */
    readonly data: number;
    readonly clusters: number;
    readonly table: number;
    /** The root: a place of its own, or a cluster on FAT32. */
    readonly root: { readonly at: number; readonly bytes: number } | number;
    readonly bits: 12 | 16 | 32;
}

function layoutOf(image: ImageSource): Layout | undefined {
    if (image.bytes < 512) return undefined;
    const head = image.read(0, 512).slice();
    const view = viewOf(head);
    const [sector, perCluster] = [view.getUint16(11, true), head[13] ?? 0];
    const [reserved, tables, rootEntries] = [
        view.getUint16(14, true),
        head[16] ?? 0,
        view.getUint16(17, true),
    ];
    const powers =
        [512, 1024, 2048, 4096].includes(sector) && perCluster > 0 && (perCluster & (perCluster - 1)) === 0;
    if (view.getUint16(510) !== 0x55aa || !powers || reserved === 0 || tables === 0 || tables > 2)
        return undefined;
    const sectors = view.getUint16(19, true) || view.getUint32(32, true);
    const tableSectors = view.getUint16(22, true) || view.getUint32(36, true);
    const rootSectors = Math.ceil((rootEntries * ENTRY) / sector);
    const rootAt = reserved + tables * tableSectors;
    const clusters = Math.floor((sectors - rootAt - rootSectors) / perCluster);
    if (tableSectors === 0 || clusters < 1) return undefined;
    const bits = clusters < 4085 ? 12 : clusters < 65525 ? 16 : 32;
    // A table too short for its clusters would send the reader into the files.
    if ((clusters + 2) * bits > tableSectors * sector * 8) return undefined;
    return {
        clusterBytes: sector * perCluster,
        data: (rootAt + rootSectors) * sector,
        clusters,
        table: reserved * sector,
        root: bits === 32 ? view.getUint32(44, true) : { at: rootAt * sector, bytes: rootEntries * ENTRY },
        bits,
    };
}

export const isFat = (image: ImageSource): boolean => layoutOf(image) !== undefined;

/** The short name, `ADSP    MDT`; two bits say that a half of it is in small letters. */
function shortName(entry: Uint8Array): string {
    const small = entry[12] ?? 0;
    const part = (from: number, to: number, bit: number): string => {
        const text = nameOf(entry.subarray(from, to)).trimEnd();
        return (small & bit) === 0 ? text : text.toLowerCase();
    };
    const [name, end] = [part(0, 8, 8), part(8, 11, 16)];
    return end === '' ? name : `${name}.${end}`;
}

/** 13 letters of a long name; the rest after its zero is filled with ones. */
function longPart(entry: Uint8Array): string {
    const view = viewOf(entry);
    const places = [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30];
    const codes = places.map((at) => view.getUint16(at, true));
    const end = codes.indexOf(0);
    return String.fromCharCode(...(end === -1 ? codes : codes.slice(0, end)));
}

export function readFat(image: ImageSource): DriverFile[] {
    const layout = layoutOf(image);
    if (layout === undefined) throw damaged();
    const { clusterBytes, data, clusters, table, root, bits } = layout;

    const next = (cluster: number): number => {
        const at = Math.floor((cluster * bits) / 8);
        const view = viewOf(image.read(table + at, bits === 32 ? 4 : 2).slice());
        if (bits === 32) return view.getUint32(0, true) & 0x0fffffff;
        const value = view.getUint16(0, true);
        if (bits === 16) return value;
        return cluster % 2 === 0 ? value & 0xfff : value >> 4;
    };
    /** The clusters of a file; `most` ends a chain that runs in a circle. */
    const chain = function* (first: number, most: number): Generator<number> {
        let cluster = first;
        for (let count = 0; count < most; count += 1) {
            if (cluster < 2 || cluster >= clusters + 2) return;
            yield cluster;
            cluster = next(cluster);
        }
    };
    const content = function* (first: number, bytes: number): Generator<Uint8Array> {
        let left = bytes;
        for (const cluster of chain(first, Math.ceil(bytes / clusterBytes))) {
            yield image.read(data + (cluster - 2) * clusterBytes, Math.min(left, clusterBytes));
            left -= clusterBytes;
        }
        if (left > 0) throw damaged();
    };
    /** The size of a directory is in no entry: it is that of its clusters. */
    const directory = (first: number): Inode => {
        const most = Math.ceil(LARGEST_DIRECTORY / clusterBytes) + 1;
        const bytes = [...chain(first, most)].length * clusterBytes;
        return { kind: 'directory', bytes, content: () => content(first, bytes) };
    };

    // The size of a directory costs a walk over its clusters, so nobody asks for it before its turn: the limits of
    // `walk` count directories as it enters them.
    const inodes: (() => Inode)[] = [
        typeof root === 'number'
            ? () => directory(root)
            : () => ({
                  kind: 'directory',
                  bytes: root.bytes,
                  content: () => [image.read(root.at, root.bytes)],
              }),
    ];
    const entries = (all: Uint8Array): Entry[] => {
        const found: Entry[] = [];
        let long = '';
        for (let at = 0; at + ENTRY <= all.length; at += ENTRY) {
            const entry = all.slice(at, at + ENTRY);
            const [mark = 0, attributes = 0] = [entry[0], entry[11]];
            if (mark === 0) break;
            if (mark === 0xe5) {
                long = '';
                continue;
            }
            if ((attributes & 0x3f) === LONG) {
                long = longPart(entry) + long;
                if (long.length > LONGEST_NAME) throw damaged();
                continue;
            }
            const name = nameOf(new TextEncoder().encode(long)) || shortName(entry);
            long = '';
            if ((attributes & LABEL) !== 0 || mark === 0x2e) continue;
            const view = viewOf(entry);
            const first = view.getUint16(26, true) + (bits === 32 ? view.getUint16(20, true) * 65536 : 0);
            const bytes = view.getUint32(28, true);
            const isDirectory = (attributes & DIRECTORY) !== 0;
            inodes.push(
                isDirectory
                    ? () => directory(first)
                    : () => ({ kind: 'file', bytes, content: () => content(first, bytes) }),
            );
            found.push([name, inodes.length - 1]);
        }
        return found;
    };
    return walk(0, (number) => (inodes[number] as () => Inode)(), entries);
}
