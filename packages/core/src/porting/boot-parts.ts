// Takes a boot image of version 0 to 2 apart and puts it together again with other parts.
//
// The hash in the header goes over every part and its size, so it also proves that the bench reads the layout as
// the builder of the image did. An image where it does not fit is refused and never repacked.
//
// The header is in AOSP, `system/tools/mkbootimg/include/bootimg/bootimg.h`, the hash in `mkbootimg.py`.

import type { InstallError } from '../systems/errors.js';
import { concatBytes } from '../xiaomi/digest.js';
import { bootLayout } from './boot-image.js';
import type { BootPart } from './boot-image.js';
import { long, textOf, viewOf } from './files/image.js';
import type { ImageSource } from './files/image.js';

export type Hash = (pieces: readonly Uint8Array[]) => Uint8Array;

export interface BootParts {
    readonly pageSize: number;
    readonly header: Uint8Array;
    /** In the order they have in the file. */
    readonly contents: Map<BootPart['name'], Uint8Array>;
}

const SIZES: Readonly<Record<BootPart['name'], number>> = {
    kernel: 8,
    ramdisk: 16,
    second: 24,
    recoveryDtbo: 1632,
    dtb: 1648,
};
const HASH = 576;
const HASH_FIELD = 32;
const DTBO_PLACE = 1636;

function hashOf(contents: BootParts['contents'], sha1: Hash): Uint8Array {
    return sha1(
        [...contents.values()].flatMap((part) => {
            const size = new Uint8Array(4);
            viewOf(size).setUint32(0, part.length, true);
            return [part, size];
        }),
    );
}

/** `unknown` makes the error for an image whose layout or end the bench does not know. */
export function readBootParts(source: ImageSource, sha1: Hash, unknown: () => InstallError): BootParts {
    const { version, pageSize, parts, end } = bootLayout(source);
    if (version > 2) throw unknown();
    if (source.bytes > end) {
        // Behind the parts there is nothing, or the signature an unlocked bootloader does not ask for.
        const rest = source.read(end, Math.min(pageSize, source.bytes - end));
        const signed = textOf(rest.subarray(0, 4)) === 'AVB0';
        const footer = textOf(source.read(source.bytes - 64, 4));
        if (!rest.every((byte) => byte === 0) && (!signed || footer !== 'AVBf')) throw unknown();
    }
    const header = source.read(0, pageSize).slice();
    const contents: BootParts['contents'] = new Map(
        parts.map(({ name, at, bytes }) => [name, source.read(at, bytes).slice()]),
    );
    if (!hashOf(contents, sha1).every((byte, index) => byte === header[HASH + index])) throw unknown();
    const dtbo = parts.find(({ name }) => name === 'recoveryDtbo');
    if (dtbo !== undefined && dtbo.bytes > 0 && long(viewOf(header), DTBO_PLACE) !== dtbo.at) throw unknown();
    return { pageSize, header, contents };
}

/** The image of these parts, with their sizes, places and hash in the header. */
export function writeBootParts({ pageSize, header: old, contents }: BootParts, sha1: Hash): Uint8Array {
    const header = old.slice();
    const view = viewOf(header);
    const pieces: Uint8Array[] = [header];
    let at = pageSize;
    for (const [name, part] of contents) {
        view.setUint32(SIZES[name], part.length, true);
        if (name === 'recoveryDtbo' && part.length > 0) view.setBigUint64(DTBO_PLACE, BigInt(at), true);
        const fill = new Uint8Array(Math.ceil(part.length / pageSize) * pageSize - part.length);
        pieces.push(part, fill);
        at += part.length + fill.length;
    }
    header.fill(0, HASH, HASH + HASH_FIELD);
    header.set(hashOf(contents, sha1), HASH);
    return concatBytes(...pieces);
}
