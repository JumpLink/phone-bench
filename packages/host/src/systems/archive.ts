// Takes the drivers and the kernel of a system out of its download, without a phone.
//
// That is how the maker's drivers come back when another system has replaced them: the
// image of a newer Android has them in `super`, one image with several partitions in it.

import { closeSync, existsSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { DRIVER_DIRECTORIES, InstallError, _, fmt, imageKind } from '@phone-bench/core';
import type { CapturedImage, PhoneCapture, Release } from '@phone-bench/core';

import { writePrivate } from '../private-files.js';
import type { InstallEvent, StoredCapture } from './api.js';
import { MANIFEST } from './capture.js';
import { requireSpace } from './download.js';
import { Sha256, hashInto } from './files.js';
import { stampId } from './partitions.js';
import { fetchFiles, workDirectory } from './prepare.js';
import { openUpdatePackage } from './update-package.js';
import { messageOf } from './seams.js';
import type { SystemsContext } from './seams.js';

const UNPACK_MS = 60 * 60_000;
const SUPER = 'super';
/** The update package that a recovery installs; it has all images of a system in it. */
const PACKAGE = 'package';
const SPARSE_MAGIC = 0xed26ff3a;

/** The size a sparse image has when it is written out, or undefined for a plain one. */
function sparseSize(path: string): number | undefined {
    const head = new Uint8Array(28);
    const file = openSync(path, 'r');
    try {
        readSync(file, head, 0, head.length, 0);
    } finally {
        closeSync(file);
    }
    const view = new DataView(head.buffer);
    if (view.getUint32(0, true) !== SPARSE_MAGIC) return undefined;
    return view.getUint32(12, true) * view.getUint32(16, true);
}

/** Takes the drivers out of a `super` image. The answer has the path of each partition. */
async function openSuper(
    context: SystemsContext,
    image: string,
    directory: string,
): Promise<Map<string, string>> {
    const run = async (argv: readonly string[]): Promise<string> => {
        try {
            const { ok, stderr } = await context.run(argv, { timeoutMs: UNPACK_MS });
            return ok ? '' : stderr.trim().slice(-300) || String(argv[0]);
        } catch {
            throw new InstallError(
                fmt(_('{program} is missing on this computer; it comes with the Android tools'), {
                    program: argv[0] ?? '',
                }),
            );
        }
    };
    let plain = image;
    const size = sparseSize(image);
    if (size !== undefined) {
        requireSpace(context, size);
        plain = join(directory, 'super.raw');
        const error = await run(['simg2img', image, plain]);
        if (error !== '') throw new InstallError(_('the archive is damaged'));
        rmSync(image);
    }
    const target = join(directory, 'drivers');
    mkdirSync(target);
    requireSpace(context, statSync(plain).size);
    const found = new Map<string, string>();
    for (const name of DRIVER_DIRECTORIES) {
        // A phone with two slots has them in the first one; the second is empty.
        for (const partition of [name, `${name}_a`]) {
            await run(['lpunpack', `--partition=${partition}`, plain, target]);
            const path = join(target, `${partition}.img`);
            if (existsSync(path) && statSync(path).size > 0) found.set(partition, path);
        }
    }
    rmSync(plain);
    if (found.size === 0) throw new InstallError(_('there are no drivers in this image'));
    return found;
}

/** See `SystemsBackend.captureRelease`. */
export async function captureRelease(
    context: SystemsContext,
    release: Release,
    onEvent: (event: InstallEvent) => void = () => undefined,
): Promise<StoredCapture> {
    const packages = release.files.filter(({ role }) => role === PACKAGE);
    const files =
        packages.length > 0
            ? packages
            : release.files.filter(({ role }) => role === SUPER || imageKind(role) !== undefined);
    if (files.length === 0) {
        throw new InstallError(_('the download of this system has no image the bench can take out'));
    }
    const { createdAt, id } = stampId(`${release.codename}-${release.system}`);
    const root = context.capturesRoot;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const staging = join(root, `${id}.partial`);
    const work = workDirectory(context);
    try {
        mkdirSync(staging, { mode: 0o700 });
        const hooks = { onEvent, checkCancelled: () => undefined };
        const paths = await fetchFiles(context, files, hooks, work);
        const missing: { name: string; error: string }[] = [];
        const update = paths.get(PACKAGE);
        if (update !== undefined) {
            paths.delete(PACKAGE);
            onEvent({ kind: 'unpack', file: packages[0]?.name ?? PACKAGE });
            for (const [name, path] of await openUpdatePackage(context, update, work)) paths.set(name, path);
        }
        const whole = paths.get(SUPER);
        if (whole !== undefined) {
            paths.delete(SUPER);
            onEvent({ kind: 'unpack', file: `${SUPER}.img` });
            try {
                for (const [name, path] of await openSuper(context, whole, work)) paths.set(name, path);
            } catch (error) {
                missing.push({ name: SUPER, error: messageOf(error).replaceAll(work, '') });
            }
        } else if (![...paths.keys()].some((name) => imageKind(name) === 'drivers')) {
            missing.push({
                name: 'vendor',
                error: _('the download has the drivers in a form the bench cannot open'),
            });
        }
        const images: CapturedImage[] = [];
        for (const [partition, path] of paths) {
            const target = join(staging, `${partition}.img`);
            // The cache can be on another disk; a hole in the image stays one.
            const { ok } = await context.run(['cp', '--sparse=always', '--reflink=auto', path, target], {
                timeoutMs: UNPACK_MS,
            });
            if (!ok) throw new InstallError(_('there is not enough space on this computer for the backup'));
            images.push({
                partition,
                kind: imageKind(partition) ?? 'firmware',
                bytes: statSync(target).size,
                sha256: (await hashInto(new Sha256(), target)).hex(),
            });
        }
        const capture: PhoneCapture = {
            codename: release.codename,
            system: `${release.system} ${release.version}`,
            drivers: '',
            createdAt,
            root: false,
            images,
            facts: [],
            missing,
        };
        writePrivate(join(staging, MANIFEST), JSON.stringify(capture, null, 2));
        const path = join(root, id);
        renameSync(staging, path);
        return { id, path, capture };
    } finally {
        for (const path of [staging, work]) rmSync(path, { recursive: true, force: true });
    }
}
