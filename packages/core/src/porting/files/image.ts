// What the readers of the driver images share.
//
// The images come from a phone or a download, so nothing in them is trusted: a reader asks for no byte
// outside the image, and it stops at limits no real image reaches.

import { InstallError } from '../../systems/errors.js';

/**
 * Reads from an image. `read` gives exactly `length` bytes, or it throws. They can be a view of a larger
 * piece, so whoever keeps some of them copies them.
 */
export interface ImageSource {
    readonly bytes: number;
    read(at: number, length: number): Uint8Array;
}

export interface DriverFile {
    /** From the root of the image, such as `etc/vintf/manifest.xml`. */
    readonly path: string;
    readonly bytes: number;
    /** Where a link leads; it has no content of its own. */
    readonly link?: string;
    /** The content, piece by piece. Missing when the bench cannot read this form. */
    readonly content?: () => Iterable<Uint8Array>;
}

export const MOST_FILES = 200_000;
export const DEEPEST = 32;
/** Larger ones exist nowhere: a directory of 16 MB has a hundred thousand names. */
export const LARGEST_DIRECTORY = 16 * 1024 * 1024;
export const LONGEST_LINK = 4096;
/** All directories together; one that contains itself would be read for ever. */
const MOST_NAMES = 256 * 1024 * 1024;
/** A larger file is no driver, and an empty one of a made-up size would take for ever. */
export const LARGEST_FILE = 4 * 1024 ** 3;
/** All files together; a partition of drivers has some GB. Made-up sizes would keep the bench busy. */
export const LARGEST_TOTAL = 32 * 1024 ** 3;
/** How much a reader asks for at once. */
export const PIECE = 1024 * 1024;

export const damaged = (): InstallError => new InstallError('the image is damaged');

export const viewOf = (bytes: Uint8Array): DataView =>
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** A 64 bit number; no size and no place in an image is above 2^53. */
export function long(view: DataView, at: number): number {
    const value = view.getUint32(at + 4, true) * 2 ** 32 + view.getUint32(at, true);
    if (!Number.isSafeInteger(value)) throw damaged();
    return value;
}

const decoder = new TextDecoder();

/** The text up to the first zero. */
export function textOf(bytes: Uint8Array): string {
    const end = bytes.indexOf(0);
    return decoder.decode(end === -1 ? bytes : bytes.subarray(0, end));
}

/** The same for a name that people will see: it must not steer their terminal. */
export const nameOf = (bytes: Uint8Array): string => textOf(bytes).replace(/\p{Cc}/gu, '?');

export function joined(pieces: Iterable<Uint8Array>, bytes: number): Uint8Array {
    const all = new Uint8Array(bytes);
    let at = 0;
    for (const piece of pieces) {
        if (at + piece.length > bytes) throw damaged();
        all.set(piece, at);
        at += piece.length;
    }
    if (at !== bytes) throw damaged();
    return all;
}

/** An entry of a directory: its name and the number of its inode. */
export type Entry = readonly [name: string, inode: number];

export interface Inode {
    readonly kind: 'directory' | 'file' | 'link' | 'other';
    readonly bytes: number;
    readonly content?: () => Iterable<Uint8Array>;
}

/** Walks from the root; `open` reads an inode, `entries` the content of a directory. */
export function walk(
    root: number,
    open: (inode: number) => Inode,
    entries: (content: Uint8Array) => readonly Entry[],
): DriverFile[] {
    const files: DriverFile[] = [];
    let seen = 0;
    let read = 0;
    let total = 0;
    const small = ({ bytes, content }: Inode, most: number): Uint8Array => {
        if (content === undefined || bytes > most) throw damaged();
        return joined(content(), bytes);
    };
    const enter = (directory: Inode, path: string, depth: number): void => {
        if (depth > DEEPEST) throw damaged();
        read += directory.bytes;
        if (read > MOST_NAMES) throw damaged();
        for (const [name, number] of entries(small(directory, LARGEST_DIRECTORY))) {
            if (name === '.' || name === '..') continue;
            seen += 1;
            if (seen > MOST_FILES || name === '' || name.includes('/')) throw damaged();
            const inode = open(number);
            const at = path === '' ? name : `${path}/${name}`;
            if (inode.kind === 'directory') enter(inode, at, depth + 1);
            if (inode.kind === 'link') {
                files.push({ path: at, bytes: 0, link: nameOf(small(inode, LONGEST_LINK)) });
            }
            if (inode.kind === 'file') {
                const { bytes, content } = inode;
                total += bytes;
                if (total > LARGEST_TOTAL) throw damaged();
                files.push({ path: at, bytes, ...(bytes <= LARGEST_FILE && { content }) });
            }
        }
    };
    const top = open(root);
    if (top.kind !== 'directory') throw damaged();
    enter(top, '', 0);
    return files;
}

/** The kind of an inode, from its mode as Unix writes it. */
export function kindOf(mode: number): Inode['kind'] {
    const type = mode >> 12;
    if (type === 4) return 'directory';
    if (type === 8) return 'file';
    return type === 10 ? 'link' : 'other';
}
