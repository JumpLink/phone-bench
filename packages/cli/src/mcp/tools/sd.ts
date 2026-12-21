// The SD card and root-install tools: what the card is, and the background
// jobs that copy to it or write a root file system onto the console.
//
// A tool that wipes the card is destructive and says so; the partition one
// also wants the card's size in bytes as confirmation, read from sd_status
// first.

import {
    eject,
    fixCardArchiveBits,
    formatLinux,
    jobStatus,
    listDisks,
    sdJobsRoot,
    mount,
    partition,
    startCopy,
    startInstall,
} from '@phone-bench/host';

import { schema } from '../tool.js';
import type { Tool } from '../tool.js';

/** An optional text argument; an empty one counts as missing. */
const text = (value: unknown): string | undefined =>
    value === undefined || value === null || value === '' ? undefined : String(value);

const DEVICE = {
    type: 'string',
    description: 'whole disk from sd_status, e.g. /dev/sdc',
} as const;

export const sdTools: readonly Tool[] = [
    {
        name: 'sd_status',
        description:
            'Removable disks and loop devices with partitions (start/size in 512-byte sectors, type, ' +
            "filesystem, label, mounts), whether the layout is hekate's (FAT32 at 16 MiB, optional Linux " +
            "0x83 after it) and whether the disk is hekate's USB mass storage. Read this before any sd_ write.",
        inputSchema: schema(),
        readOnly: true,
        handler: () => ({ disks: listDisks() }),
    },
    {
        name: 'sd_job',
        description:
            'State of an sd_copy or root_install job (running with its last progress line, done, failed, ' +
            'died) and, when finished, what it verified: an sd_copy how many source files are missing or ' +
            'differ in size, a root_install the SHA-256 read back from the partition. Without job: the last five.',
        inputSchema: schema({ job: { type: 'string' } }),
        readOnly: true,
        handler: (args) => jobStatus(sdJobsRoot(), text(args.job)),
    },
    {
        name: 'sd_mount',
        description:
            "Mount the card's partitions under /run/media as the desktop does; returns the mount points.",
        inputSchema: schema({ device: DEVICE }, ['device']),
        readOnly: false,
        handler: (args) => ({ mounts: mount(String(args.device)) }),
    },
    {
        name: 'sd_eject',
        description:
            'Unmount every partition of the card and power the card reader slot off, so it can be pulled ' +
            'and put back into the Switch. Refuses while a copy job runs.',
        inputSchema: schema({ device: DEVICE }, ['device']),
        readOnly: false,
        handler: (args) => eject(String(args.device)),
    },
    {
        name: 'sd_copy',
        description:
            "Start a background copy between a host directory and the card's FAT partition (mounted, see " +
            'sd_mount): restore copies host_dir onto the card, backup copies the card into a new, empty ' +
            'host_dir. subdir narrows the card side (e.g. emuMMC/SD00/Nintendo/Contents/registered). Never ' +
            'deletes; follow the job with sd_job, which verifies every file by name and size at the end.',
        inputSchema: schema(
            {
                direction: { type: 'string', enum: ['restore', 'backup'] },
                device: DEVICE,
                host_dir: { type: 'string', description: 'absolute path on the host' },
                subdir: { type: 'string', description: "path relative to the card's FAT root" },
                dry_run: { type: 'boolean' },
            },
            ['direction', 'device', 'host_dir'],
        ),
        readOnly: false,
        handler: (args) =>
            startCopy(
                String(args.direction),
                String(args.device),
                String(args.host_dir),
                String(args.subdir ?? ''),
                { dryRun: args.dry_run === true },
            ),
    },
    {
        name: 'root_install',
        description:
            "Start a background write of a root file system onto the console's Linux partition over SSH " +
            '(10.0.0.2): the console must run the RAM initramfs (entry VIBERAM). image is a VibeOS system zip ' +
            '(rootfs.img.N + vibeos-sums.txt) or a plain ext4 image on the host. Only a partition labelled ' +
            'vibeos on the SD card, never partition 1, the eMMC or a mounted one. The console reads it back ' +
            "and the SHA-256 must match. payload (tar) is unpacked into the written root and debs_dir's .deb " +
            'files land in /var/lib/vibeos/device/debs for the first boot (build-vibeos-payload.sh builds ' +
            'both). Follow it with sd_job.',
        inputSchema: schema(
            {
                image: { type: 'string', description: 'absolute host path of the system zip or image' },
                partition: { type: 'string', description: 'on the console, default /dev/mmcblk0p2' },
                payload: { type: 'string', description: 'absolute host path of a tar' },
                debs_dir: { type: 'string', description: 'absolute host directory with .deb files' },
                dry_run: { type: 'boolean' },
            },
            ['image'],
        ),
        readOnly: false,
        handler: (args) =>
            startInstall(String(args.image), String(args.partition ?? '/dev/mmcblk0p2'), {
                payload: text(args.payload),
                debsDir: text(args.debs_dir),
                dryRun: args.dry_run === true,
            }),
    },
    {
        name: 'sd_fix_archive_bit',
        description:
            "hekate's Fix Archive Bit from the host, on the card's mounted FAT partition: Horizon finds a game " +
            "(every NCA folder of parts 00, 01, ...) only by the folder's FAT archive bit, which a copy from " +
            'Linux leaves unset, so games report corrupted data. Sets the bit on folders holding a file 00, ' +
            'clears it on the others. sd_copy restores do this themselves. dry_run counts only.',
        inputSchema: schema({ device: DEVICE, dry_run: { type: 'boolean' } }, ['device']),
        readOnly: false,
        handler: (args) => fixCardArchiveBits(String(args.device), { dryRun: args.dry_run === true }),
    },
    {
        name: 'sd_partition',
        description:
            "WIPES the card: repartition it as hekate's partition manager does, FAT32 for Horizon and " +
            'homebrew plus a Linux ext4 partition of linux_gib (0 for none). Back up the FAT content first. ' +
            "confirm_bytes must equal the disk's bytes from sd_status. dry_run returns the plan only.",
        inputSchema: schema(
            {
                device: DEVICE,
                linux_gib: { type: 'integer', minimum: 0 },
                confirm_bytes: { type: 'integer' },
                fat_label: { type: 'string' },
                linux_label: { type: 'string' },
                dry_run: { type: 'boolean' },
            },
            ['device', 'linux_gib', 'confirm_bytes'],
        ),
        readOnly: false,
        destructive: true,
        handler: (args) =>
            partition(String(args.device), Number(args.linux_gib) * 1024, Number(args.confirm_bytes), {
                fatLabel: text(args.fat_label) ?? 'SWITCH SD',
                linuxLabel: text(args.linux_label) ?? 'vibeos',
                dryRun: args.dry_run === true,
            }),
    },
    {
        name: 'sd_format_linux',
        description: "Format the card's Linux partition (hekate layout) as ext4. Wipes that partition only.",
        inputSchema: schema({ device: DEVICE, label: { type: 'string' }, dry_run: { type: 'boolean' } }, [
            'device',
        ]),
        readOnly: false,
        destructive: true,
        handler: (args) =>
            formatLinux(String(args.device), {
                label: text(args.label) ?? 'vibeos',
                dryRun: args.dry_run === true,
            }),
    },
];
