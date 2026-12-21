// The Switch SD card on this machine: find it with lsblk, lay it out as
// hekate does and format it through UDisks.
//
// Every write goes through UDisks, which lets the active desktop session
// partition and format a removable disk without a password, as long as no own
// mkfs arguments are passed (those need an admin, tested 2026-12-02).
//
// The layout repeats hekate's partition manager (nyx gui_tools_partition_manager.c)
// for an SD card with a Linux partition and no Android or emuMMC partition.
// hekate keeps a key cache at MBR byte 0x80; it rebuilds that on the next boot.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
    KNAME_PATTERN,
    SECTOR,
    SdError,
    _,
    checkLabel,
    describeLayout,
    fmt,
    hekateLayout,
    partitionPlan,
    requireWritableCard,
} from '@phone-bench/core';
import type { SdDisk, SdPartition } from '@phone-bench/core';

import { runProgram } from '../program.js';

const UDISKS = 'org.freedesktop.UDisks2';
const UDISKS_BLOCK = '/org/freedesktop/UDisks2/block_devices/';
// Every call fails at once instead of opening a password dialog on the desktop.
const NO_PROMPT = "'auth.no_user_interaction': <true>";

/** Runs one program and refuses a failed one; the tests hand over a fake. */
export type SdRunner = (argv: readonly string[]) => string;

export function run(argv: readonly string[]): string {
    const result = runProgram(argv, { timeoutMs: 900_000 });
    if (!result.ok) {
        throw new SdError(`${argv[0] ?? 'program'}: ${(result.stderr || result.stdout).trim()}`);
    }
    return result.stdout;
}

function sysInt(path: string): number {
    return Number.parseInt(readFileSync(path, 'utf8').trim(), 10);
}

/** Removable disks and loop devices with their partitions, for sd_status. */
export function listDisks(runner: SdRunner = run, sysBlock: string = '/sys/block'): SdDisk[] {
    // A flat list grouped by PKNAME: without the NAME column lsblk does not nest.
    const columns = 'KNAME,PKNAME,PATH,SIZE,TYPE,RM,RO,TRAN,MODEL,FSTYPE,LABEL,PARTTYPE,MOUNTPOINTS';
    const parsed = JSON.parse(runner(['lsblk', '-J', '-l', '-b', '-o', columns])) as {
        blockdevices?: Record<string, unknown>[];
    };
    const rows = parsed.blockdevices ?? [];
    for (const dev of rows) {
        dev.children = rows.filter((row) => row.pkname === dev.kname);
    }
    const disks: SdDisk[] = [];
    for (const dev of rows) {
        if (dev.type !== 'disk' && dev.type !== 'loop') continue;
        if (dev.type === 'disk' && !dev.rm) continue;
        if (!dev.size) continue;
        disks.push(diskRecord(dev, sysBlock));
    }
    return disks;
}

function diskRecord(dev: Record<string, unknown>, sysBlock: string): SdDisk {
    const kname = String(dev.kname);
    const children = (dev.children as Record<string, unknown>[] | undefined) ?? [];
    const parts: SdPartition[] = [];
    for (const child of children) {
        if (child.type !== 'part') continue;
        const base = join(sysBlock, kname, String(child.kname));
        parts.push({
            path: String(child.path),
            start: sysInt(join(base, 'start')),
            sectors: sysInt(join(base, 'size')),
            type: (child.parttype as string | null) ?? null,
            fstype: (child.fstype as string | null) ?? null,
            label: (child.label as string | null) ?? null,
            mountpoints: ((child.mountpoints as (string | null)[] | null) ?? []).filter(
                (mount): mount is string => typeof mount === 'string' && mount !== '',
            ),
        });
    }
    const model = String(dev.model ?? '').trim() || null;
    const bytes = Number(dev.size);
    const disk = {
        path: String(dev.path),
        kname,
        bytes,
        sectors: Math.floor(bytes / SECTOR),
        removable: Boolean(dev.rm),
        read_only: Boolean(dev.ro),
        transport: (dev.tran as string | null) ?? null,
        model,
        hekate_ums: model === 'SD RAW',
        partitions: parts,
    };
    return { ...disk, layout: describeLayout(disk) };
}

/** One whole disk by its kernel name; refuses a partition, a non-removable disk. */
export function findDisk(device: string, runner: SdRunner = run, sysBlock: string = '/sys/block'): SdDisk {
    const kname = device.replace(/^\/dev\//, '');
    if (!KNAME_PATTERN.test(kname)) throw new SdError(fmt(_('not a whole disk name: {device}'), { device }));
    for (const disk of listDisks(runner, sysBlock)) {
        if (disk.kname === kname) return disk;
    }
    throw new SdError(fmt(_('{device}: not a removable disk or loop device'), { device }));
}

function objectPath(path: string): string {
    return UDISKS_BLOCK + path.replace(/^\/dev\//, '');
}

function call(runner: SdRunner, path: string, method: string, ...args: string[]): string {
    return runner([
        'gdbus',
        'call',
        '--system',
        '--timeout',
        '900',
        '--dest',
        UDISKS,
        '--object-path',
        objectPath(path),
        '--method',
        `${UDISKS}.${method}`,
        ...args,
    ]);
}

/** The UDisks options dictionary; never lets a call open a password dialog. */
export function options(label?: string): string {
    if (label === undefined) return `{${NO_PROMPT}}`;
    return `{'label': <'${label}'>, ${NO_PROMPT}}`;
}

export function unmount(runner: SdRunner, part: SdPartition): void {
    if (part.mountpoints.length > 0) {
        call(runner, part.path, 'Filesystem.Unmount', options());
    }
}

export interface PartitionOptions {
    fatLabel?: string;
    linuxLabel?: string;
    dryRun?: boolean;
    runner?: SdRunner;
    sysBlock?: string;
    /** Where the desktop mounts; a test points it at a temp dir. */
    desktopMounts?: string;
}

/**
 * Repartitions the card as hekate would. Wipes everything on it.
 *
 * The labels and the guards are checked before the first write.
 */
export function partition(
    device: string,
    linuxMib: number,
    confirmBytes: number,
    optionsIn: PartitionOptions = {},
): Record<string, unknown> & { partitions?: readonly SdPartition[] } {
    const fatLabel = optionsIn.fatLabel ?? 'SWITCH SD';
    const linuxLabel = optionsIn.linuxLabel ?? 'vibeos';
    const runner = optionsIn.runner ?? run;
    const sysBlock = optionsIn.sysBlock ?? '/sys/block';
    checkLabel(fatLabel);
    checkLabel(linuxLabel);
    const disk = findDisk(device, runner, sysBlock);
    requireWritableCard(disk, confirmBytes, optionsIn.desktopMounts);
    const plan = partitionPlan(disk, linuxMib, fatLabel, linuxLabel);
    if (optionsIn.dryRun) return { ...plan, dry_run: true };
    const layout = hekateLayout(disk.sectors, linuxMib);
    // Unmount all before wiping any, so a failed unmount leaves the card whole.
    for (const part of disk.partitions) unmount(runner, part);
    for (const part of disk.partitions) {
        // Without this the old FAT, which starts where the new one will, is
        // found again on the new partition and mounted before it is formatted.
        call(runner, part.path, 'Block.Format', 'empty', options());
    }
    call(runner, disk.path, 'Block.Format', 'dos', options());
    call(
        runner,
        disk.path,
        'PartitionTable.CreatePartitionAndFormat',
        String(layout.fat_start * SECTOR),
        String(layout.fat_sectors * SECTOR),
        '0x0c',
        '',
        options(),
        'vfat',
        options(fatLabel),
    );
    if (linuxMib) {
        call(
            runner,
            disk.path,
            'PartitionTable.CreatePartitionAndFormat',
            String(layout.linux_start * SECTOR),
            String(layout.linux_sectors * SECTOR),
            '0x83',
            '',
            options(),
            'ext4',
            options(linuxLabel),
        );
    }
    const after = findDisk(device, runner, sysBlock);
    if (!after.layout.hekate || after.layout.linux_mib !== linuxMib) {
        throw new SdError(
            fmt(_('{device}: the new partitions are not the planned layout: {partitions}'), {
                device,
                partitions: JSON.stringify(after.partitions),
            }),
        );
    }
    return { ...plan, dry_run: false, partitions: after.partitions };
}

export interface FormatOptions {
    label?: string;
    dryRun?: boolean;
    runner?: SdRunner;
    sysBlock?: string;
    desktopMounts?: string;
}

/** ext4 on the card's Linux partition (the 0x83 one after the FAT). */
export function formatLinux(device: string, optionsIn: FormatOptions = {}): Record<string, unknown> {
    const label = optionsIn.label ?? 'vibeos';
    const runner = optionsIn.runner ?? run;
    const sysBlock = optionsIn.sysBlock ?? '/sys/block';
    checkLabel(label);
    const disk = findDisk(device, runner, sysBlock);
    requireWritableCard(disk, undefined, optionsIn.desktopMounts);
    if (!disk.layout.hekate || !disk.layout.linux_mib) {
        throw new SdError(fmt(_('{device}: no hekate layout with a Linux partition'), { device }));
    }
    const part = disk.partitions[1] as SdPartition;
    const result: Record<string, unknown> = {
        partition: part.path,
        label,
        was: part.fstype,
        dry_run: optionsIn.dryRun === true,
    };
    if (optionsIn.dryRun) return result;
    unmount(runner, part);
    call(runner, part.path, 'Block.Format', 'ext4', options(label));
    return result;
}
