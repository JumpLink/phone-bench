// Reads a boot image and says what would keep a phone from starting it.
//
// WHY. A bootloader that dislikes an image goes back to fastboot or stays black without a word. Most of
// the reasons can be seen before: the layout is another than that of the image the phone starts today, or the
// bootloader cannot lay its overlay (`dtbo`) over the device tree.
//
// The format is in AOSP, `system/tools/mkbootimg/include/bootimg/bootimg.h`, and `dtbo` in "Implement DTOs".

import { InstallError } from '../systems/errors.js';
import { _, fmt } from '../i18n.js';
import { parseDeviceTree, texts } from './device-tree.js';
import type { TreeNode } from './device-tree.js';
import { damaged, textOf, viewOf } from './files/image.js';
import type { ImageSource } from './files/image.js';

const HEADER = 4096;
/** A kernel with everything built in has 60 MB. */
const LARGEST_KERNEL = 256 * 1024 * 1024;
const LARGEST_TREE = 16 * 1024 * 1024;
const MOST_TREES = 64;
const AVB_FOOTER = 64;
const TREE_MAGIC = 0xd00dfeed;
const OVERLAYS_MAGIC = 0xd7b7ab1e;
/** `MZ`: a kernel for EFI starts like a Windows program. */
const EFI = 0x4d5a;

/** What the kernel is packed with; `Image` is the bare one of arm64. */
export type KernelForm = 'Image' | 'gzip' | 'lz4' | 'zstd' | 'unknown';

export interface BootImage {
    readonly version: number;
    readonly pageSize: number;
    /** Where the parts go in memory, for the older versions that say so. */
    readonly addresses?: { readonly kernel: number; readonly ramdisk: number; readonly tags: number };
    readonly kernel: { readonly bytes: number; readonly form: KernelForm; readonly efi: boolean };
    readonly ramdiskBytes: number;
    readonly commandLine: string;
    /** In a part of their own or at the end of the kernel. From version 3 on they are in `vendor_boot`. */
    readonly trees: readonly TreeNode[];
    /** The mark of Android Verified Boot at the end of the file. */
    readonly avbFooter: boolean;
    /** Overlays of its own for an image that starts from `recovery`. Only versions 1 and 2 have a place for them. */
    readonly recoveryDtbo?: boolean;
}

/** One overlay of `dtbo`; `labels` are the names it needs in the tree below it. */
export interface Overlay {
    readonly index: number;
    readonly model: string;
    readonly labels: readonly string[];
}

function kernelForm(start: Uint8Array): KernelForm {
    const view = viewOf(start);
    if (start.length >= 64 && view.getUint32(56) === 0x41524d64) return 'Image';
    if (view.getUint16(0) === 0x1f8b) return 'gzip';
    if (view.getUint32(0) === 0x02214c18 || view.getUint32(0) === 0x04224d18) return 'lz4';
    return view.getUint32(0) === 0x28b52ffd ? 'zstd' : 'unknown';
}

/** The trees that lie one behind the other, or at any place when `anywhere`. */
function treesIn(bytes: Uint8Array, anywhere: boolean): TreeNode[] {
    const view = viewOf(bytes);
    const found: TreeNode[] = [];
    for (let at = 0; at + 40 <= bytes.length && found.length < MOST_TREES;) {
        const next = anywhere ? bytes.indexOf(TREE_MAGIC >>> 24, at) : at;
        if (next === -1 || next + 40 > bytes.length) break;
        const size = view.getUint32(next + 4);
        const fits = size >= 40 && size <= LARGEST_TREE && next + size <= bytes.length;
        // Version 17 is the one every tool writes; four bytes alone also occur in code.
        if (view.getUint32(next) === TREE_MAGIC && fits && view.getUint32(next + 20) === 17) {
            found.push(parseDeviceTree(bytes.subarray(next, next + size)));
            at = next + size;
        } else if (anywhere) at = next + 1;
        else break;
    }
    return found;
}

/** A part of a boot image. All of them begin on a page of their own, in this order. */
export interface BootPart {
    readonly name: 'kernel' | 'ramdisk' | 'second' | 'recoveryDtbo' | 'dtb';
    readonly at: number;
    readonly bytes: number;
}

/** What the header says about the image, before anybody looks into its parts. */
export interface BootLayout {
    readonly version: number;
    readonly pageSize: number;
    readonly header: Uint8Array;
    readonly parts: readonly BootPart[];
    /** Behind the last part and its page. */
    readonly end: number;
}

export function bootLayout(source: ImageSource): BootLayout {
    if (source.bytes < HEADER) throw new InstallError(_('this is no boot image'));
    const header = source.read(0, HEADER).slice();
    if (textOf(header.subarray(0, 8)) !== 'ANDROID!') throw new InstallError(_('this is no boot image'));
    const view = viewOf(header);
    const word = (at: number): number => view.getUint32(at, true);
    const version = word(40);
    if (version > 4) throw new InstallError(_('the bench does not know this version of a boot image'));
    const old = version < 3;
    const pageSize = old ? word(36) : HEADER;
    if (pageSize < 2048 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) throw damaged();
    const sizes: [BootPart['name'], number][] = [
        ['kernel', word(8)],
        ['ramdisk', word(old ? 16 : 12)],
    ];
    if (old) sizes.push(['second', word(24)]);
    if (version === 1 || version === 2) sizes.push(['recoveryDtbo', word(1632)]);
    if (version === 2) sizes.push(['dtb', word(1648)]);
    let end = pageSize;
    const parts = sizes.map(([name, bytes]): BootPart => {
        const at = end;
        end += Math.ceil(bytes / pageSize) * pageSize;
        return { name, at, bytes };
    });
    return { version, pageSize, header, parts, end };
}

export function openBootImage(source: ImageSource): BootImage {
    const { version, pageSize, header, parts } = bootLayout(source);
    const view = viewOf(header);
    const word = (at: number): number => view.getUint32(at, true);
    const old = version < 3;
    const part = (name: BootPart['name']): BootPart | undefined => parts.find((one) => one.name === name);
    const kernelBytes = part('kernel')?.bytes ?? 0;
    if (kernelBytes < 64 || kernelBytes > LARGEST_KERNEL) throw damaged();
    const start = source.read(pageSize, 64).slice();
    const form = kernelForm(start);
    const trees = (): TreeNode[] => {
        if (!old) return [];
        const own = part('dtb');
        if (own === undefined || own.bytes === 0) return treesIn(source.read(pageSize, kernelBytes), true);
        if (own.bytes > LARGEST_TREE * 4) throw damaged();
        return treesIn(source.read(own.at, own.bytes), false);
    };
    return {
        version,
        pageSize,
        ...(old && { addresses: { kernel: word(12), ramdisk: word(20), tags: word(32) } }),
        kernel: { bytes: kernelBytes, form, efi: viewOf(start).getUint16(0) === EFI },
        ramdiskBytes: part('ramdisk')?.bytes ?? 0,
        commandLine: old
            ? `${textOf(header.subarray(64, 576))}${textOf(header.subarray(608, 1632))}`
            : textOf(header.subarray(44, 1580)),
        trees: trees(),
        ...((version === 1 || version === 2) && { recoveryDtbo: (part('recoveryDtbo')?.bytes ?? 0) > 0 }),
        avbFooter: textOf(source.read(source.bytes - AVB_FOOTER, 4).slice()) === 'AVBf',
    };
}

const childOf = (tree: TreeNode, name: string): TreeNode | undefined =>
    tree.children.find((child) => child.name === name);

/** The overlays of a `dtbo` image. A packed one is left out. */
export function readOverlays(source: ImageSource): Overlay[] {
    const view = viewOf(source.read(0, 32).slice());
    if (view.getUint32(0) !== OVERLAYS_MAGIC) throw new InstallError(_('this is no dtbo image'));
    const [entryBytes, count, first] = [view.getUint32(12), view.getUint32(16), view.getUint32(20)];
    if (entryBytes < 8 || entryBytes > 4096 || count > 1024) throw damaged();
    return Array.from({ length: count }, (_none, index) => index).flatMap((index): Overlay[] => {
        const entry = viewOf(source.read(first + index * entryBytes, 8).slice());
        const [bytes, at] = [entry.getUint32(0), entry.getUint32(4)];
        if (bytes > LARGEST_TREE) throw damaged();
        const [tree] = treesIn(source.read(at, bytes), false);
        if (tree === undefined) return [];
        const labels = [...(childOf(tree, '__fixups__')?.properties.keys() ?? [])];
        return [{ index, model: texts(tree, 'model')[0] ?? '', labels }];
    });
}

/** The names of `overlay` that `tree` does not have. The bootloader refuses the tree for each of them. */
export function missingLabels(tree: TreeNode, overlay: Overlay): string[] {
    const known = childOf(tree, '__symbols__')?.properties;
    return overlay.labels.filter((label) => known?.has(label) !== true);
}

export interface BootFinding {
    /** `stop`: it will not start. `look`: it differs from what the phone starts today. */
    readonly kind: 'good' | 'look' | 'stop';
    readonly text: string;
}

/** The partitions an image can be meant for. */
export const IMAGE_TARGETS = ['boot', 'recovery'] as const;
export type ImageTarget = (typeof IMAGE_TARGETS)[number];

/** What the bench knows of the phone the image is for. */
export interface BootingPhone {
    /** The image it starts today. */
    readonly own?: BootImage;
    readonly overlays?: readonly Overlay[];
    /** The one its bootloader takes, `androidboot.dtbo_idx`. */
    readonly overlay?: number;
    readonly partition?: ImageTarget;
}

const hex = (value: number): string => `0x${value.toString(16)}`;

function layoutFindings(image: BootImage, own: BootImage): BootFinding[] {
    const differs = (name: string, now: string, before: string): BootFinding[] =>
        now === before
            ? []
            : [
                  {
                      kind: 'look',
                      text: fmt(_('{name}: {now}, but the image this phone starts today has {before}'), {
                          name,
                          now,
                          before,
                      }),
                  },
              ];
    const place = (one: BootImage, part: 'kernel' | 'ramdisk' | 'tags'): string =>
        one.addresses === undefined ? '-' : hex(one.addresses[part]);
    const found = [
        ...differs(_('version of the image'), String(image.version), String(own.version)),
        ...differs(_('page size'), String(image.pageSize), String(own.pageSize)),
        ...differs(_('address of the kernel'), place(image, 'kernel'), place(own, 'kernel')),
        ...differs(_('address of the ramdisk'), place(image, 'ramdisk'), place(own, 'ramdisk')),
        ...differs(_('address of the tags'), place(image, 'tags'), place(own, 'tags')),
    ];
    return found.length > 0
        ? found
        : [{ kind: 'good', text: _('The layout is that of the image this phone starts today.') }];
}

function overlayFindings(image: BootImage, { overlays = [], overlay }: BootingPhone): BootFinding[] {
    const wanted = overlays.find(({ index }) => index === overlay);
    if (wanted === undefined || image.trees.length === 0) return [];
    const [missing = []] = image.trees
        .map((tree) => missingLabels(tree, wanted))
        .sort((a, b) => a.length - b.length);
    if (missing.length === 0) {
        return [
            {
                kind: 'good',
                text: fmt(_('Overlay {index} of dtbo fits: all {count} labels it needs are there.'), {
                    index: wanted.index,
                    count: wanted.labels.length,
                }),
            },
        ];
    }
    const names = `${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ' …' : ''}`;
    return [
        {
            kind: 'stop',
            text: fmt(
                _(
                    'The bootloader lays overlay {index} of dtbo over the device tree, and {count} labels it needs are missing: {names}. Such an image falls back to fastboot or stays black.',
                ),
                { index: wanted.index, count: missing.length, names },
            ),
        },
    ];
}

/**
 * One tree that names a board and its processor needs no overlay, as those of the mainline kernel. The trees of a
 * maker name only the processor, and there is one for each of its versions.
 */
const isWhole = ({ trees }: BootImage): boolean =>
    trees.length === 1 && trees.every((tree) => texts(tree, 'compatible').length > 1);

/** What only counts for an image in the `recovery` partition. */
function recoveryFindings(image: BootImage): BootFinding[] {
    const found: BootFinding[] = [];
    if (!image.avbFooter) {
        found.push({
            kind: 'look',
            text: _(
                'The image has no AVB footer. The bootloader of the Mi 10T Pro refuses such an image in the recovery partition, also when it is unlocked. An unsigned footer is enough there: "avbtool add_hash_footer" with "--algorithm NONE".',
            ),
        });
    }
    if (image.recoveryDtbo === false && image.trees.length > 0 && !isWhole(image)) {
        found.push({
            kind: 'look',
            text: _(
                'The image brings no dtbo of its own (recovery_dtbo). For an image in the recovery partition the bootloader looks for the overlays inside the image and not in the dtbo partition. Without them it finds no device tree and goes into fastboot, unless the tree in the image is complete. "mkbootimg --recovery_dtbo" puts them in.',
            ),
        });
    }
    return found;
}

/** Everything that can be said without the phone. */
export function checkBootImage(image: BootImage, target: BootingPhone = {}): BootFinding[] {
    const { own } = target;
    const findings: BootFinding[] = [];
    if (own !== undefined) findings.push(...layoutFindings(image, own));
    if (image.kernel.efi && own?.kernel.efi !== true) {
        findings.push({
            kind: 'look',
            text: _(
                'The kernel starts with "MZ", the mark of EFI. Some bootloaders of Xiaomi refuse that; a kernel without EFI, or a "nop" in its first four bytes, helps.',
            ),
        });
    }
    if (image.version < 3 && image.trees.length === 0) {
        findings.push({ kind: 'stop', text: _('There is no device tree in the image.') });
    }
    // The partition `dtbo` does not count for such an image, see `recoveryFindings`.
    if (target.partition === 'recovery' && image.recoveryDtbo !== undefined) {
        return [...findings, ...recoveryFindings(image)];
    }
    if (target.partition === 'recovery') findings.push(...recoveryFindings(image));
    return [...findings, ...overlayFindings(image, target)];
}
