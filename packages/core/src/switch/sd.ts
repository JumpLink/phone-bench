// The Switch SD card's layout: hekate's partition scheme and the guards a
// write to a card must pass, as pure arithmetic over a disk record.
//
// WHAT THIS IS. hekate's partition manager lays a card out as MBR, FAT32 from
// sector 0x8000 (16 MiB, the SD allocation unit), and optionally a Linux
// partition (type 0x83) after it, aligned down to 16 MiB. Horizon,
// Atmosphère and hekate read such a card as one they partitioned themselves.
//
// WHY IT IS HERE AND NOT IN THE HOST. These numbers decide whether a write
// hits the right sectors. A test can compare them with a real card's layout
// without a card, and the host only runs lsblk and UDisks around them.

import { BenchError } from '../errors.js';
import { _, fmt } from '../i18n.js';

/** The failures a person is meant to read. */
export class SdError extends BenchError {}

/** The sector size every disk record counts in. */
export const SECTOR = 512;
/** 16 MiB: hekate's AU_ALIGN_SECTORS. */
export const AU_SECTORS = 0x8000;
export const MIB_SECTORS = 2048;
// hekate refuses a FAT partition under 1 GiB (HOS_FAT_MIN_SIZE_MB).
export const FAT_MIN_MIB = 1024;
// Linux below 8 GiB: hekate's slider snaps to 0 or 8192 MiB.
export const LINUX_MIN_MIB = 8192;
// A Switch SD card is at most 2 TB; anything larger is the wrong disk.
export const MAX_CARD_BYTES = 2 * 1000 ** 4;
export const LABEL_PATTERN = /^[A-Za-z0-9 _-]{1,11}$/;
export const KNAME_PATTERN = /^(sd[a-z]+|mmcblk[0-9]+|loop[0-9]+)$/;
/** Where UDisks mounts for the desktop session; a mount elsewhere is someone's work. */
export const DESKTOP_MOUNTS = '/run/media/';

/** One partition of a card, as lsblk and sysfs describe it. */
export interface SdPartition {
    readonly path: string;
    readonly start: number;
    readonly sectors: number;
    readonly type: string | null;
    readonly fstype: string | null;
    readonly label: string | null;
    readonly mountpoints: readonly string[];
}

/** One removable disk or loop device. */
export interface SdDisk {
    readonly path: string;
    readonly kname: string;
    readonly bytes: number;
    readonly sectors: number;
    readonly removable: boolean;
    readonly read_only: boolean;
    readonly transport: string | null;
    readonly model: string | null;
    readonly hekate_ums: boolean;
    readonly partitions: readonly SdPartition[];
    readonly layout: { hekate: boolean; linux_mib?: number; linux_fstype?: string | null };
}

/** Sector numbers of hekate's layout for one card. */
export interface Layout {
    readonly total_sectors: number;
    readonly fat_start: number;
    readonly fat_sectors: number;
    readonly linux_start: number;
    readonly linux_sectors: number;
}

/** The layout as the JSON answer shows it. */
export function layoutRecord(layout: Layout): Record<string, number> {
    return {
        total_sectors: layout.total_sectors,
        fat_start: layout.fat_start,
        fat_sectors: layout.fat_sectors,
        fat_mib: Math.floor(layout.fat_sectors / MIB_SECTORS),
        linux_start: layout.linux_start,
        linux_sectors: layout.linux_sectors,
        linux_mib: Math.floor(layout.linux_sectors / MIB_SECTORS),
    };
}

/** The partitions hekate writes for a card of totalSectors with linuxMib. */
export function hekateLayout(totalSectors: number, linuxMib: number): Layout {
    if (linuxMib && linuxMib < LINUX_MIN_MIB) {
        throw new SdError(
            fmt(_('Linux partition below {min} MiB: {size}'), { min: LINUX_MIN_MIB, size: linuxMib }),
        );
    }
    const aligned = totalSectors - (totalSectors % AU_SECTORS);
    const fatMib = Math.floor(aligned / MIB_SECTORS) - 16 - linuxMib;
    if (fatMib < FAT_MIN_MIB) {
        throw new SdError(
            fmt(_('FAT partition would be {size} MiB, below {min}'), { size: fatMib, min: FAT_MIN_MIB }),
        );
    }
    const fatSectors = fatMib * MIB_SECTORS;
    const linuxStart = AU_SECTORS + fatSectors;
    return {
        total_sectors: totalSectors,
        fat_start: AU_SECTORS,
        fat_sectors: fatSectors,
        linux_start: linuxMib ? linuxStart : 0,
        linux_sectors: linuxMib * MIB_SECTORS,
    };
}

/** Whether the partitions are hekate's FAT (+ Linux) layout, and its size. */
export function describeLayout(disk: Pick<SdDisk, 'sectors' | 'partitions'>): SdDisk['layout'] {
    const parts = disk.partitions;
    const fat = parts[0];
    if (fat === undefined || (fat.type !== '0xc' && fat.type !== '0xb') || fat.start !== AU_SECTORS) {
        return { hekate: false };
    }
    const linux = parts[1];
    const linuxMib =
        linux !== undefined && linux.type === '0x83' ? Math.floor(linux.sectors / MIB_SECTORS) : 0;
    let want: Layout;
    try {
        want = hekateLayout(disk.sectors, linuxMib);
    } catch {
        return { hekate: false };
    }
    const got = [fat.start, fat.sectors, linuxMib ? (linux as SdPartition).start : 0];
    const ok =
        got[0] === want.fat_start &&
        got[1] === want.fat_sectors &&
        got[2] === want.linux_start &&
        parts.length <= 2;
    return {
        hekate: ok,
        linux_mib: linuxMib,
        linux_fstype: linuxMib ? (linux as SdPartition).fstype : null,
    };
}

/** The guards every write passes: the right disk, nothing in use. */
export function requireWritableCard(
    disk: Pick<SdDisk, 'path' | 'bytes' | 'read_only' | 'partitions'>,
    confirmBytes: number | undefined,
    desktopMounts: string = DESKTOP_MOUNTS,
): void {
    if (disk.read_only) throw new SdError(fmt(_('{path} is read-only'), { path: disk.path }));
    if (disk.bytes > MAX_CARD_BYTES) {
        throw new SdError(fmt(_('{path} is larger than any Switch SD card'), { path: disk.path }));
    }
    if (confirmBytes !== undefined && confirmBytes !== disk.bytes) {
        throw new SdError(
            fmt(_('{path} has {bytes} bytes, the confirmation says {confirm}'), {
                path: disk.path,
                bytes: disk.bytes,
                confirm: confirmBytes,
            }),
        );
    }
    for (const part of disk.partitions) {
        for (const mount of part.mountpoints) {
            if (!mount.startsWith(desktopMounts)) {
                throw new SdError(
                    fmt(_('{path} is mounted at {mount}, not by the desktop'), { path: part.path, mount }),
                );
            }
        }
    }
}

/** Refuses a label UDisks would reject, or that a shell would split. */
export function checkLabel(label: string): string {
    if (!LABEL_PATTERN.test(label)) {
        throw new SdError(
            fmt(_('label must be 1-11 of A-Z a-z 0-9 space _ -: {label}'), { label: JSON.stringify(label) }),
        );
    }
    return label;
}

/** The plan of a repartition: the layout and the steps a person reads. */
export function partitionPlan(
    disk: Pick<SdDisk, 'path' | 'sectors' | 'partitions'>,
    linuxMib: number,
    fatLabel: string,
    linuxLabel: string,
): { device: string; layout: Record<string, number>; steps: string[] } {
    const layout = hekateLayout(disk.sectors, linuxMib);
    const steps = disk.partitions.map((part) =>
        fmt(_('unmount and wipe the signature of {path}'), { path: part.path }),
    );
    steps.push(fmt(_('new MBR on {path}'), { path: disk.path }));
    steps.push(
        fmt(_("FAT32 '{label}' at sector {start}, {sectors} sectors"), {
            label: fatLabel,
            start: layout.fat_start,
            sectors: layout.fat_sectors,
        }),
    );
    if (linuxMib) {
        steps.push(
            fmt(_("Linux (0x83) ext4 '{label}' at sector {start}, {sectors} sectors"), {
                label: linuxLabel,
                start: layout.linux_start,
                sectors: layout.linux_sectors,
            }),
        );
    }
    return { device: disk.path, layout: layoutRecord(layout), steps };
}

/** The FAT partition a copy works on: the first one, and it must be FAT. */
export function fatPartition(disk: Pick<SdDisk, 'path' | 'layout' | 'partitions'>): SdPartition {
    if (!disk.layout.hekate && disk.partitions.length !== 1) {
        throw new SdError(fmt(_('{path}: no FAT partition to copy to or from'), { path: disk.path }));
    }
    const part = disk.partitions[0];
    if (part === undefined || part.fstype !== 'vfat') {
        throw new SdError(
            fmt(_('{path} is {fstype}, not FAT'), {
                path: part?.path ?? disk.path,
                fstype: part?.fstype ?? 'missing',
            }),
        );
    }
    return part;
}

/** A subdirectory of the card root, refused when it escapes it. */
export function cardSubdir(subdir: string): string {
    const parts = (subdir || '.').split('/').filter((part) => part !== '' && part !== '.');
    if ((subdir || '').startsWith('/') || parts.includes('..')) {
        throw new SdError(
            fmt(_('subdir must stay inside the card: {subdir}'), { subdir: JSON.stringify(subdir) }),
        );
    }
    return parts.join('/');
}
