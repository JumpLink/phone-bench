// Reads the files of a tar, as a phone without root gives its drivers.

import {
    type DriverFile,
    type ImageSource,
    LARGEST_TOTAL,
    MOST_FILES,
    PIECE,
    damaged,
    joined,
    nameOf,
    textOf,
} from './image.js';

const BLOCK = 512;
const LONGEST_NAME = 8192;

/** A number in a header: octal text, or bytes after a set bit for one that is too large for it. */
function numberOf(field: Uint8Array): number {
    if (((field[0] ?? 0) & 0x80) !== 0) {
        const value = field.subarray(1).reduce((sum, byte) => sum * 256 + byte, 0);
        if (!Number.isSafeInteger(value)) throw damaged();
        return value;
    }
    const text = textOf(field).trim();
    if (!/^[0-7]*$/.test(text)) throw damaged();
    return text === '' ? 0 : Number.parseInt(text, 8);
}

export function isTar(image: ImageSource): boolean {
    return image.bytes >= BLOCK && textOf(image.read(257, 5)) === 'ustar';
}

export function readTar(image: ImageSource): DriverFile[] {
    const files: DriverFile[] = [];
    const byPath = new Map<string, DriverFile>();
    let longName: string | undefined;
    let longLink: string | undefined;
    let total = 0;
    /** The second name of a file counts in full: whoever copies the files writes its content twice. */
    const add = (file: DriverFile): void => {
        total += file.bytes;
        if (total > LARGEST_TOTAL) throw damaged();
        files.push(file);
    };
    let at = 0;
    for (let count = 0; at + BLOCK <= image.bytes; count += 1) {
        if (count > 2 * MOST_FILES) throw damaged();
        const head = image.read(at, BLOCK);
        if (head.every((byte) => byte === 0)) break;
        const bytes = numberOf(head.subarray(124, 136));
        const type = String.fromCharCode(head[156] ?? 0);
        const start = at + BLOCK;
        // A phone that was cut off leaves a tar without its end: what came whole counts.
        if (start + bytes > image.bytes) break;
        at = start + Math.ceil(bytes / BLOCK) * BLOCK;
        const content = function* (): Generator<Uint8Array> {
            for (let from = 0; from < bytes; from += PIECE) {
                yield image.read(start + from, Math.min(PIECE, bytes - from));
            }
        };
        if (type === 'L' || type === 'K') {
            if (bytes > LONGEST_NAME) throw damaged();
            const name = nameOf(joined(content(), bytes));
            if (type === 'L') longName = name;
            else longLink = name;
            continue;
        }
        const folder = nameOf(head.subarray(345, 500));
        const short = nameOf(head.subarray(0, 100));
        const path = longName ?? (folder === '' ? short : `${folder}/${short}`);
        const link = longLink ?? nameOf(head.subarray(157, 257));
        longName = undefined;
        longLink = undefined;
        const clean = path.replace(/^(\.?\/)+/, '');
        if (type === '2') add({ path: clean, bytes: 0, link });
        if (type === '0' || type === '\0') {
            const file = { path: clean, bytes, content };
            add(file);
            byPath.set(path, file);
        }
        // The second name of a file: tar writes its content once.
        const first = type === '1' ? byPath.get(link) : undefined;
        if (first !== undefined) add({ ...first, path: clean });
    }
    return files;
}
