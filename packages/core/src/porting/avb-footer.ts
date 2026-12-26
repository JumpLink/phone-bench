// The unsigned footer of Android Verified Boot: the hash of the image, and at the very end of the partition the
// place where it lies. Some bootloaders look for it also when they are unlocked, but then ask for no signature.
//
// The format is in AOSP, `external/avb/libavb`: `avb_vbmeta_image.h`, `avb_hash_descriptor.h`, `avb_footer.h`.
// All numbers are big-endian. `avbtool add_hash_footer --algorithm NONE` writes the same.

import { concatBytes, utf8 } from '../xiaomi/digest.js';
import type { Hash } from './boot-parts.js';
import { viewOf } from './files/image.js';

export const AVB_BLOCK = 4096;
const HEADER = 256;
const DESCRIPTOR = 132;
const FOOTER = 64;
/** What the hash and the footer need behind the image. */
export const AVB_SPACE = 2 * AVB_BLOCK;

const roundUp = (value: number, step: number): number => Math.ceil(value / step) * step;

/** The descriptor of the hash in a header that names no algorithm. */
function unsigned(image: Uint8Array, partition: string, salt: Uint8Array, sha256: Hash): Uint8Array {
    const [name, digest] = [utf8(partition), sha256([salt, image])];
    const descriptor = new Uint8Array(roundUp(DESCRIPTOR + name.length + salt.length + digest.length, 8));
    const view = viewOf(descriptor);
    view.setBigUint64(0, 2n);
    view.setBigUint64(8, BigInt(descriptor.length - 16));
    view.setBigUint64(16, BigInt(image.length));
    descriptor.set(utf8('sha256'), 24);
    view.setUint32(56, name.length);
    view.setUint32(60, salt.length);
    view.setUint32(64, digest.length);
    descriptor.set(concatBytes(name, salt, digest), DESCRIPTOR);

    const blob = new Uint8Array(HEADER + roundUp(descriptor.length, 64));
    const head = viewOf(blob);
    blob.set(utf8('AVB0'));
    head.setUint32(4, 1);
    head.setBigUint64(20, BigInt(blob.length - HEADER));
    // Without keys their places are the end of the descriptors.
    head.setBigUint64(64, BigInt(descriptor.length));
    head.setBigUint64(80, BigInt(descriptor.length));
    head.setBigUint64(104, BigInt(descriptor.length));
    blob.set(utf8('phone-bench'), 128);
    blob.set(descriptor, HEADER);
    return blob;
}

export interface Piece {
    readonly at: number;
    readonly bytes: Uint8Array;
}

/**
 * What a file of the size of the partition has to hold; the rest is zeros. `image` is a multiple of a block long.
 */
export function withAvbFooter(
    image: Uint8Array,
    partition: string,
    partitionBytes: number,
    salt: Uint8Array,
    sha256: Hash,
): Piece[] {
    const blob = unsigned(image, partition, salt, sha256);
    const footer = new Uint8Array(FOOTER);
    const view = viewOf(footer);
    footer.set(utf8('AVBf'));
    view.setUint32(4, 1);
    view.setBigUint64(12, BigInt(image.length));
    view.setBigUint64(20, BigInt(image.length));
    view.setBigUint64(28, BigInt(blob.length));
    return [
        { at: 0, bytes: image },
        { at: image.length, bytes: blob },
        { at: partitionBytes - FOOTER, bytes: footer },
    ];
}
