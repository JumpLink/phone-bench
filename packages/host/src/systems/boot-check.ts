// Checks a boot image on this computer against what a stored capture knows about the phone.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { UsageError, _, checkBootImage, fmt, openBootImage, readOverlays } from '@phone-bench/core';
import type { BootFinding, BootImage, BootingPhone, ImageTarget } from '@phone-bench/core';

import type { StoredCapture } from './api.js';
import { ImageFileSource } from './image-file.js';

export interface BootCheck {
    readonly image: BootImage;
    readonly findings: readonly BootFinding[];
}

function withImage<T>(path: string, read: (image: ImageFileSource) => T): T {
    const image = new ImageFileSource(path);
    try {
        return read(image);
    } finally {
        image.close();
    }
}

/** The image of a partition in a capture. A phone with slots has `boot_a`. */
export function storedImage({ path, capture }: StoredCapture, name: string): string | undefined {
    const image = capture.images.find(({ partition }) => partition.replace(/_[ab]$/, '') === name);
    const file = image && /^\w+$/.test(image.partition) ? join(path, `${image.partition}.img`) : '';
    return file !== '' && existsSync(file) ? file : undefined;
}

/** What the capture says about the start of its phone. */
function targetOf(capture: StoredCapture, partition: ImageTarget): BootingPhone {
    const facts = join(capture.path, 'kernel.txt');
    const started = existsSync(facts) ? readFileSync(facts, 'utf8') : '';
    const chosen = /androidboot\.dtbo_idx=(\d+)/.exec(started)?.[1];
    const boot = storedImage(capture, partition) ?? storedImage(capture, 'boot');
    const dtbo = storedImage(capture, 'dtbo');
    return {
        ...(boot !== undefined && { own: withImage(boot, openBootImage) }),
        ...(dtbo !== undefined && { overlays: withImage(dtbo, readOverlays) }),
        ...(chosen !== undefined && { overlay: Number(chosen) }),
    };
}

/** Reads the image and, with a capture, compares it with the one the phone starts today. */
export function checkBoot(path: string, capture?: StoredCapture, partition: ImageTarget = 'boot'): BootCheck {
    if (!existsSync(path)) throw new UsageError(fmt(_('there is no file {path}'), { path }));
    const image = withImage(path, openBootImage);
    const target = capture === undefined ? {} : targetOf(capture, partition);
    return { image, findings: checkBootImage(image, { ...target, partition }) };
}
