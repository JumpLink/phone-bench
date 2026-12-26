// Makes an image for the `recovery` partition out of the boot image of a system, so that a phone holds two
// systems: one in `boot` and this one in `recovery`.
//
// WHY A BOOT IMAGE DOES NOT START THERE AS IT IS. For `recovery` the bootloader takes the overlays from inside the
// image (`recovery_dtbo`) and not from the partition `dtbo`. A boot image has none, so the bootloader finds no
// device tree and goes into fastboot. Some also want the footer of Android Verified Boot, even without a signature.

import { _, fmt } from '../i18n.js';
import { InstallError } from '../systems/errors.js';
import { UsageError } from '../errors.js';
import { AVB_BLOCK, AVB_SPACE, withAvbFooter } from './avb-footer.js';
import type { Piece } from './avb-footer.js';
import { bootLayout, missingLabels, openBootImage, readOverlays } from './boot-image.js';
import { readBootParts, writeBootParts } from './boot-parts.js';
import type { Hash } from './boot-parts.js';
import { damaged, viewOf } from './files/image.js';
import type { ImageSource } from './files/image.js';

const LARGEST_PARTITION = 1024 ** 3;
const LARGEST_DTBO = 64 * 1024 * 1024;

export interface RecoveryFromBoot {
    /** The size of the partition: the footer has to be at its very end. */
    readonly bytes: number;
    readonly pieces: readonly Piece[];
    readonly overlays: number;
    /** An overlay fits a device tree of the image. If none does, the two are not from one system. */
    readonly fits: boolean;
}

export interface Hashes {
    readonly sha1: Hash;
    readonly sha256: Hash;
}

export function requirePartitionBytes(bytes: number): void {
    if (Number.isInteger(bytes) && bytes > 0 && bytes <= LARGEST_PARTITION && bytes % AVB_BLOCK === 0) return;
    throw new UsageError(_('the size of a partition is a number of bytes that 4096 divides, up to 1 GB'));
}

/** The table and its overlays, without what fills the partition behind them. */
function wholeDtbo(dtbo: ImageSource): Uint8Array {
    const bytes = viewOf(dtbo.read(0, 32).slice()).getUint32(4);
    if (bytes < 32 || bytes > dtbo.bytes || bytes > LARGEST_DTBO) throw damaged();
    return dtbo.read(0, bytes).slice();
}

export function recoveryFromBoot(
    boot: ImageSource,
    dtbo: ImageSource,
    partitionBytes: number,
    { sha1, sha256 }: Hashes,
): RecoveryFromBoot {
    requirePartitionBytes(partitionBytes);
    const { version } = bootLayout(boot);
    if (version !== 1 && version !== 2) {
        throw new InstallError(
            fmt(
                _(
                    'this boot image has version {version}; only versions 1 and 2 have a place for the dtbo of a recovery',
                ),
                { version },
            ),
        );
    }
    const { trees } = openBootImage(boot);
    const overlays = readOverlays(dtbo);
    if (overlays.length === 0) {
        throw new InstallError(_('there is no overlay in the dtbo image that the bench can read'));
    }
    const parts = readBootParts(
        boot,
        sha1,
        () =>
            new InstallError(
                _(
                    'this boot image is signed or built in a way the bench does not know, so it is not repacked',
                ),
            ),
    );
    if ((parts.contents.get('recoveryDtbo')?.length ?? 0) > 0) {
        throw new InstallError(_('this image has a dtbo of its own already: it is one for the recovery'));
    }
    parts.contents.set('recoveryDtbo', wholeDtbo(dtbo));
    const packed = writeBootParts(parts, sha1);
    const image = new Uint8Array(Math.ceil(packed.length / AVB_BLOCK) * AVB_BLOCK);
    image.set(packed);
    if (image.length + AVB_SPACE > partitionBytes) {
        throw new InstallError(
            fmt(_('the image needs {needed} bytes, and the recovery partition has {bytes}'), {
                needed: image.length + AVB_SPACE,
                bytes: partitionBytes,
            }),
        );
    }
    return {
        bytes: partitionBytes,
        // The hash of the parts as salt: the same files always give the same image.
        pieces: withAvbFooter(image, 'recovery', partitionBytes, sha1([image]), sha256),
        overlays: overlays.length,
        fits: trees.some((tree) => overlays.some((overlay) => missingLabels(tree, overlay).length === 0)),
    };
}
