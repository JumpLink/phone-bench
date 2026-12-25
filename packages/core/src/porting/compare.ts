// What differs between the drivers of two captures.
//
// Whoever ports a system wants to know which drivers it took from the maker, which it changed, and which it
// left out. A file counts as the same only when its content is the same.

import type { DriverFile } from './files/index.js';

/** What a driver file is for, as far as its place says it. */
export type DriverArea =
    | 'kernel modules'
    | 'firmware'
    | 'interfaces'
    | 'libraries'
    | 'programs'
    | 'settings'
    | 'other';

export const DRIVER_AREAS: readonly DriverArea[] = [
    'kernel modules',
    'firmware',
    'interfaces',
    'libraries',
    'programs',
    'settings',
    'other',
];

const AREAS: readonly (readonly [DriverArea, RegExp])[] = [
    ['kernel modules', /\.ko$|(^|\/)modules\.\w+$/],
    ['firmware', /(^|\/)(firmware|firmware_mnt|dsp|rfs)\/|\.(mbn|mdt|b\d\d|fw|hcd|tlv)$/],
    ['interfaces', /(^|\/)hw\/|(^|\/)vintf\/|(^|\/)(lib|lib64|bin)\/(android|vendor)\.[^/]+$/],
    ['libraries', /\.so$/],
    ['programs', /(^|\/)x?bin\//],
    ['settings', /(^|\/)etc\/|\.(prop|rc|xml|conf|json)$/],
];

export const driverArea = (path: string): DriverArea =>
    AREAS.find(([, pattern]) => pattern.test(path))?.[0] ?? 'other';

export interface FileDifference {
    readonly path: string;
    readonly area: DriverArea;
    /** `unread`: both have the same size, and the bench cannot read one of them. */
    readonly change: 'changed' | 'only first' | 'only second' | 'unread';
    /** The sizes in bytes. */
    readonly first?: number;
    readonly second?: number;
}

export interface FileComparison {
    /** How many files are the same. */
    readonly same: number;
    readonly differences: readonly FileDifference[];
}

/** Whether two contents are the same; their pieces may have other sizes. */
export function sameContent(first: Iterable<Uint8Array>, second: Iterable<Uint8Array>): boolean {
    const others = second[Symbol.iterator]();
    let other: Uint8Array = new Uint8Array();
    try {
        for (const piece of first) {
            let at = 0;
            while (at < piece.length) {
                if (other.length === 0) {
                    const next = others.next();
                    if (next.done === true) return false;
                    other = next.value;
                    continue;
                }
                const length = Math.min(piece.length - at, other.length);
                for (let one = 0; one < length; one += 1) {
                    if (piece[at + one] !== other[one]) return false;
                }
                at += length;
                other = other.subarray(length);
            }
        }
        for (;;) {
            if (other.length > 0) return false;
            const next = others.next();
            if (next.done === true) return true;
            other = next.value;
        }
    } finally {
        others.return?.();
    }
}

function changeOf(first: DriverFile, second: DriverFile): FileDifference['change'] | 'same' {
    if (first.link !== undefined || second.link !== undefined) {
        return first.link === second.link ? 'same' : 'changed';
    }
    if (first.bytes !== second.bytes) return 'changed';
    if (first.content === undefined || second.content === undefined) return 'unread';
    try {
        return sameContent(first.content(), second.content()) ? 'same' : 'changed';
    } catch {
        // One damaged file says nothing about the others.
        return 'unread';
    }
}

/** Compares by path. `pause` is awaited after each file, so that a window stays alive meanwhile. */
export async function compareFiles(
    first: readonly DriverFile[],
    second: readonly DriverFile[],
    pause: () => Promise<void> = async () => {},
): Promise<FileComparison> {
    const others = new Map(second.map((file) => [file.path, file]));
    const differences: FileDifference[] = [];
    let same = 0;
    for (const file of first) {
        const { path } = file;
        const other = others.get(path);
        others.delete(path);
        const change = other === undefined ? 'only first' : changeOf(file, other);
        if (change === 'same') same += 1;
        else {
            differences.push({
                path,
                area: driverArea(path),
                change,
                first: file.bytes,
                ...(other === undefined ? {} : { second: other.bytes }),
            });
        }
        await pause();
    }
    for (const { path, bytes } of others.values()) {
        differences.push({ path, area: driverArea(path), change: 'only second', second: bytes });
    }
    return { same, differences: differences.sort((a, b) => (a.path < b.path ? -1 : 1)) };
}
