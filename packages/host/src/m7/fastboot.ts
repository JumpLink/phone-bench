// The M7 in HBOOT. Only the boot partition is ever written, and only on a
// fastboot device that answers product m7_ul.

import { readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';

import { M7Error, _, fmt, readBootImage, requireSha256 } from '@phone-bench/core';

import { fastbootSerials, getvar } from '../fastboot.js';
import type { ProgramResult } from '../program.js';
import { M7_LEASE_ID, realM7Bench } from './bench.js';
import type { M7Bench } from './bench.js';

const PRODUCT = 'm7_ul';

/** Runs a fastboot command on the one M7 in HBOOT; a failure is an error. */
export function fastbootOnM7(args: readonly string[], timeoutMs: number, bench: M7Bench): ProgramResult {
    if (bench.usbState().state !== 'fastboot') {
        throw new M7Error(_('the M7 is not in fastboot (HBOOT, FASTBOOT USB)'));
    }
    const { fastboot } = bench;
    const serials = fastbootSerials(fastboot).filter((id) => getvar(fastboot, id, 'product') === PRODUCT);
    const [serial] = serials;
    if (serial === undefined || serials.length > 1) {
        throw new M7Error(
            fmt(_('expected one fastboot device with product {product}, found {count}'), {
                product: PRODUCT,
                count: serials.length,
            }),
        );
    }
    const result = fastboot(['-s', serial, ...args], timeoutMs);
    if (result.status !== 0) throw new M7Error((result.stderr || result.stdout).trim().slice(-400));
    return result;
}

function isFile(path: string): boolean {
    try {
        return statSync(path).isFile();
    } catch {
        return false;
    }
}

/** Writes a boot image to the boot partition, and nothing else. A dry run only checks the image. */
export async function m7FlashBoot(
    path: string,
    sha256: string,
    dryRun = false,
    bench: M7Bench = realM7Bench,
): Promise<object> {
    if (!isAbsolute(path) || !isFile(path)) {
        throw new M7Error(_('image must be an absolute path to a file'));
    }
    const image = { path, ...readBootImage(readFileSync(path)) };
    requireSha256(image.sha256, sha256);
    if (dryRun) return { dry_run: true, image, usb: bench.usbState() };
    const result = await bench.lease(M7_LEASE_ID, `phone-bench m7 flash_boot ${basename(path)}`, () =>
        fastbootOnM7(['flash', 'boot', path], 120_000, bench),
    );
    return {
        flashed: 'boot',
        product: PRODUCT,
        image,
        output: `${result.stderr}${result.stdout}`.trim().split('\n').slice(-2),
        next: _('restart with how=fastboot_reboot, or a cold start by hand'),
    };
}
