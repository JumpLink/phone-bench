// The hardware-free tests of the host's SD card and copy layer.
//
// WHAT IS TESTED HERE. lsblk and UDisks are a fake host, the card is a
// directory, and the copy's worker runs in the test. Nothing touches a disk.
//
// The cases are the Python prototype's test_switch_sd.py (CardTests) and
// test_sd_copy.py, kept in the same order.

import { describe, expect, it } from '@gjsify/unit';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { pidAlive } from './jobs.js';
import { fixArchiveBits, isFat, runJob, startCopy, verify } from './switch/sd-copy.js';
import { jobStatus } from './jobs.js';
import { formatLinux, listDisks, partition } from './switch/sd.js';
import type { SdRunner } from './switch/sd.js';

/** Expects `build` to throw an error whose class name is `name` (the matcher takes only Error itself). */
function throwsNamed(build: () => unknown, name: string): void {
    let caught: unknown;
    try {
        build();
    } catch (error) {
        caught = error;
    }
    expect(caught instanceof Error ? caught.name : undefined).toBe(name);
}

// The 512 GB card hekate partitioned with 64 GiB Linux on 2026-12-02.
const CARD_SECTORS = 999743488;
const CARD_BYTES = CARD_SECTORS * 512;
const FAT: [number, number] = [32768, 865468416];
const LINUX: [number, number] = [865501184, 134217728];

type Part = [
    start: number,
    sectors: number,
    type: string | null,
    fstype: string | null,
    label: string | null,
    mounts: string[],
];

/** lsblk, /sys/block and the UDisks calls of one card reader. */
class FakeHost {
    readonly root: string;
    size: number;
    readonly rm: boolean;
    readonly calls: string[][] = [];
    partitions: Part[];

    constructor(root: string, partitions: Part[], options: { rm?: boolean; size?: number } = {}) {
        this.root = root;
        this.size = options.size ?? CARD_BYTES;
        this.rm = options.rm ?? true;
        this.partitions = [];
        this.setPartitions(partitions);
    }

    setPartitions(partitions: Part[]): void {
        this.partitions = partitions;
        const block = join(this.root, 'sdc');
        if (block !== undefined) {
            // Remove the old partition directories, as the Python fake does.
            try {
                for (const name of readdir(block))
                    rmSync(join(block, name), { recursive: true, force: true });
            } catch {
                // No card yet.
            }
        }
        mkdirSync(block, { recursive: true });
        partitions.forEach(([start, sectors], index) => {
            const directory = join(block, `sdc${index + 1}`);
            mkdirSync(directory, { recursive: true });
            writeFileSync(join(directory, 'start'), `${start}\n`);
            writeFileSync(join(directory, 'size'), `${sectors}\n`);
        });
    }

    lsblk(): string {
        const rows: Record<string, unknown>[] = [
            {
                kname: 'sda',
                pkname: null,
                path: '/dev/sda',
                size: 2 * 10 ** 12,
                type: 'disk',
                rm: false,
                ro: false,
                tran: 'sata',
                model: 'SSD',
                fstype: null,
                label: null,
                parttype: null,
                mountpoints: [null],
            },
            {
                kname: 'sdc',
                pkname: null,
                path: '/dev/sdc',
                size: this.size,
                type: 'disk',
                rm: this.rm,
                ro: false,
                tran: 'usb',
                model: 'MassStorageClass',
                fstype: null,
                label: null,
                parttype: null,
                mountpoints: [null],
            },
        ];
        this.partitions.forEach(([_start, _sectors, type, fstype, label, mounts], index) => {
            rows.push({
                kname: `sdc${index + 1}`,
                pkname: 'sdc',
                path: `/dev/sdc${index + 1}`,
                size: 1,
                type: 'part',
                rm: this.rm,
                ro: false,
                tran: null,
                model: null,
                fstype,
                label,
                parttype: type,
                mountpoints: mounts,
            });
        });
        return JSON.stringify({ blockdevices: rows });
    }

    readonly run: SdRunner = (argv) => {
        const args = [...argv];
        if (args[0] === 'lsblk') return this.lsblk();
        this.calls.push(args);
        const method = args[args.indexOf('--method') + 1] as string;
        if (method.endsWith('Block.Format') && args[args.length - 2] === 'dos') {
            this.setPartitions([]);
        } else if (method.endsWith('CreatePartitionAndFormat')) {
            const start = Math.floor(Number(args[args.length - 7]) / 512);
            const size = Math.floor(Number(args[args.length - 6]) / 512);
            const type = (args[args.length - 5] as string).replace('0x0c', '0xc');
            const fstype = args[args.length - 2] as string;
            this.setPartitions([...this.partitions, [start, size, type, fstype, null, []]]);
        }
        return '()\n';
    };
}

function readdir(path: string): string[] {
    try {
        return readdirSync(path);
    } catch {
        return [];
    }
}

function hekateCard(mounted = true): Part[] {
    return [
        [FAT[0], FAT[1], '0xc', 'vfat', 'SWITCH SD', mounted ? ['/run/media/u/SWITCH SD'] : []],
        [LINUX[0], LINUX[1], '0x83', null, null, []],
    ];
}

export default async () => {
    await describe('the card through lsblk', async () => {
        await it('lists only removable disks and knows the layout', () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-sd-'));
            try {
                const host = new FakeHost(root, hekateCard());
                const disks = listDisks(host.run, root);
                expect(disks.map((disk) => disk.path)).toStrictEqual(['/dev/sdc']);
                expect(disks[0]?.layout).toStrictEqual({
                    hekate: true,
                    linux_mib: 65536,
                    linux_fstype: null,
                });
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it('does not call a card as it comes hekate layout', () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-sd-'));
            try {
                const host = new FakeHost(root, [
                    [2048, CARD_SECTORS - 2048, '0xc', 'vfat', 'SWITCH SD', []],
                ]);
                expect(listDisks(host.run, root)[0]?.layout.hekate).toBe(false);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it('partitions: unmount, wipe, create through UDisks', () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-sd-'));
            try {
                const host = new FakeHost(root, hekateCard());
                const result = partition('/dev/sdc', 65536, CARD_BYTES, { runner: host.run, sysBlock: root });
                const methods = host.calls.map((argv) => [
                    (argv[argv.indexOf('--object-path') + 1] as string).split('/').at(-1),
                    (argv[argv.indexOf('--method') + 1] as string).split('.').slice(-2).join('.'),
                ]);
                expect(methods).toStrictEqual([
                    ['sdc1', 'Filesystem.Unmount'],
                    ['sdc1', 'Block.Format'],
                    ['sdc2', 'Block.Format'],
                    ['sdc', 'Block.Format'],
                    ['sdc', 'PartitionTable.CreatePartitionAndFormat'],
                    ['sdc', 'PartitionTable.CreatePartitionAndFormat'],
                ]);
                const fat = host.calls.at(-2) as string[];
                const linux = host.calls.at(-1) as string[];
                expect(fat.slice(-7, -4)).toStrictEqual([String(FAT[0] * 512), String(FAT[1] * 512), '0x0c']);
                expect(fat.at(-2)).toBe('vfat');
                expect(linux.slice(-7, -4)).toStrictEqual([
                    String(LINUX[0] * 512),
                    String(LINUX[1] * 512),
                    '0x83',
                ]);
                expect(linux.at(-2)).toBe('ext4');
                for (const argv of host.calls) {
                    expect(argv.at(-1)?.includes("'auth.no_user_interaction': <true>")).toBe(true);
                }
                expect(result.dry_run).toBe(false);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it('writes nothing on a dry run', () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-sd-'));
            try {
                const host = new FakeHost(root, hekateCard());
                const plan = partition('/dev/sdc', 32768, CARD_BYTES, {
                    dryRun: true,
                    runner: host.run,
                    sysBlock: root,
                });
                expect(host.calls).toStrictEqual([]);
                expect((plan.layout as Record<string, number>).linux_mib).toBe(32768);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it('refuses the wrong disk, a bad confirmation, label or mount', () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-sd-'));
            try {
                const host = new FakeHost(root, hekateCard());
                expect(() =>
                    partition('/dev/sdc', 65536, CARD_BYTES - 512, { runner: host.run, sysBlock: root }),
                ).toThrow(/confirmation/);
                expect(() =>
                    partition('/dev/sda', 65536, 2 * 10 ** 12, { runner: host.run, sysBlock: root }),
                ).toThrow(/not a removable/);
                expect(() =>
                    partition('/dev/sdc1', 65536, CARD_BYTES, { runner: host.run, sysBlock: root }),
                ).toThrow(/whole disk/);
                expect(() =>
                    partition('/dev/sdc', 65536, CARD_BYTES, {
                        fatLabel: "x'y",
                        runner: host.run,
                        sysBlock: root,
                    }),
                ).toThrow(/label/);
                const busy = new FakeHost(root, [
                    [FAT[0], FAT[1], '0xc', 'vfat', 'SWITCH SD', ['/mnt/switch']],
                ]);
                expect(() =>
                    partition('/dev/sdc', 0, CARD_BYTES, { runner: busy.run, sysBlock: root }),
                ).toThrow(/not by the desktop/);
                const huge = new FakeHost(root, [], { size: 4 * 10 ** 12 });
                expect(() =>
                    partition('/dev/sdc', 0, 4 * 10 ** 12, { runner: huge.run, sysBlock: root }),
                ).toThrow(/larger/);
                expect(host.calls.length + busy.calls.length + huge.calls.length).toBe(0);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it('formats only the Linux partition', () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-sd-'));
            try {
                const host = new FakeHost(root, hekateCard());
                const result = formatLinux('/dev/sdc', { label: 'vibeos', runner: host.run, sysBlock: root });
                expect(result.partition).toBe('/dev/sdc2');
                expect(host.calls.length).toBe(1);
                const first = host.calls[0] as string[];
                expect((first[first.indexOf('--object-path') + 1] as string).endsWith('/sdc2')).toBe(true);
                expect(first.at(-2)).toBe('ext4');
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it("refuses to format without hekate's layout", () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-sd-'));
            try {
                const host = new FakeHost(root, [
                    [2048, CARD_SECTORS - 2048, '0xc', 'vfat', 'SWITCH SD', []],
                ]);
                throwsNamed(() => formatLinux('/dev/sdc', { runner: host.run, sysBlock: root }), 'SdError');
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });
    });

    await describe('the copy', async () => {
        interface Setup {
            readonly root: string;
            readonly host: FakeHost;
            readonly jobs: string;
            readonly card: string;
            readonly source: string;
        }
        function setup(): Setup {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-copy-'));
            const sysBlock = join(root, 'sys');
            const jobs = join(root, 'jobs');
            const card = join(root, 'media/SWITCH SD');
            mkdirSync(card, { recursive: true });
            const host = new FakeHost(sysBlock, [
                [FAT[0], FAT[1], '0xc', 'vfat', 'SWITCH SD', [card]],
                [LINUX[0], LINUX[1], '0x83', 'ext4', 'vibeos', []],
            ]);
            const source = join(root, 'backup');
            mkdirSync(join(source, 'atmosphere'), { recursive: true });
            writeFileSync(join(source, 'atmosphere/config.ini'), 'x'.repeat(10));
            writeFileSync(join(source, 'emummc.ini'), '[emummc]\n');
            return { root, host, jobs, card, source };
        }
        const start = (
            setupIn: Setup,
            direction: string,
            hostDir: string,
            subdir = '',
            extra: Record<string, unknown> = {},
        ) =>
            startCopy(direction, '/dev/sdc', hostDir, subdir, {
                runner: setupIn.host.run,
                sysBlock: join(setupIn.root, 'sys'),
                root: setupIn.jobs,
                spawn: false,
                desktopMounts: join(setupIn.root, 'media') + '/',
                ...extra,
            });

        await it('restores then backs up, verifying both ways', () => {
            const s = setup();
            try {
                const job = start(s, 'restore', s.source);
                expect(runJob(join(s.jobs, String(job.job)), { quiet: true, attributes: () => 0x10 })).toBe(
                    0,
                );
                const status = jobStatus(s.jobs, String(job.job)) as unknown as {
                    state: string;
                    files: number;
                    missing_or_differing: number;
                };
                expect([status.state, status.files, status.missing_or_differing]).toStrictEqual([
                    'done',
                    2,
                    0,
                ]);
                expect(readFileSync(join(s.card, 'atmosphere/config.ini'), 'utf8')).toBe('x'.repeat(10));

                const target = join(s.root, 'new-backup');
                const backup = start(s, 'backup', target, 'atmosphere');
                expect(
                    runJob(join(s.jobs, String(backup.job)), { quiet: true, attributes: () => 0x10 }),
                ).toBe(0);
                expect(readFileSync(join(target, 'config.ini'), 'utf8')).toBe('x'.repeat(10));
            } finally {
                rmSync(s.root, { recursive: true, force: true });
            }
        });

        await it('names the files that differ', () => {
            const s = setup();
            try {
                mkdirSync(join(s.card, 'atmosphere'), { recursive: true });
                writeFileSync(join(s.card, 'atmosphere/config.ini'), 'short');
                const result = verify(s.source, s.card);
                expect(result.missing_or_differing).toBe(2);
                expect(result.sample).toStrictEqual(['atmosphere/config.ini', 'emummc.ini']);
            } finally {
                rmSync(s.root, { recursive: true, force: true });
            }
        });

        await it('counts a dry run without creating a job', () => {
            const s = setup();
            try {
                const plan = start(s, 'restore', s.source, '', { dryRun: true });
                expect([plan.files, plan.bytes]).toStrictEqual([2, 19]);
                expect(exists(s.jobs)).toBe(false);
            } finally {
                rmSync(s.root, { recursive: true, force: true });
            }
        });

        await it('guards the card, the host path and the direction', () => {
            const s = setup();
            try {
                expect(() => start(s, 'restore', s.source, '../etc')).toThrow(/inside the card/);
                expect(() => start(s, 'restore', 'backup')).toThrow(/absolute/);
                expect(() => start(s, 'backup', s.source)).toThrow(/not empty/);
                expect(() => start(s, 'sideways', s.source)).toThrow(/direction/);
                const empty = join(s.root, 'empty');
                mkdirSync(empty);
                expect(() => start(s, 'restore', empty)).toThrow(/no files/);
                s.host.setPartitions([[FAT[0], FAT[1], '0xc', 'vfat', 'SWITCH SD', []]]);
                expect(() => start(s, 'restore', s.source)).toThrow(/sd_mount/);
            } finally {
                rmSync(s.root, { recursive: true, force: true });
            }
        });

        await it('runs one job at a time', () => {
            const s = setup();
            try {
                const job = start(s, 'restore', s.source);
                const specFile = join(s.jobs, String(job.job), 'spec.json');
                const spec = JSON.parse(readFileSync(specFile, 'utf8')) as Record<string, unknown>;
                spec.pid = process.pid; // A live process stands in for the worker.
                writeFileSync(specFile, JSON.stringify(spec));
                expect(() => start(s, 'restore', s.source)).toThrow(/still running/);
                spec.pid = 2 ** 22 + 1;
                writeFileSync(specFile, JSON.stringify(spec));
                expect((jobStatus(s.jobs, String(job.job)) as { state: string }).state).toBe('died');
                expect(() => jobStatus(s.jobs, '../x')).toThrow(/no such job/);
            } finally {
                rmSync(s.root, { recursive: true, force: true });
            }
        });
    });

    await describe('the archive bit', async () => {
        await it('sets it on part folders and clears it elsewhere', () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-archive-'));
            try {
                const nca = join(root, 'Nintendo/Contents/registered/0000001A/abc.nca');
                mkdirSync(nca, { recursive: true });
                writeFileSync(join(nca, '00'), 'x');
                const ok = join(root, 'Nintendo/Contents/registered/0000001B/def.nca');
                mkdirSync(ok, { recursive: true });
                writeFileSync(join(ok, '00'), 'x');
                mkdirSync(join(root, 'switch'));
                // As Linux leaves them: no archive bit, except one set by hand on a plain folder.
                const attrs = new Map<string, number>();
                const collect = (directory: string): void => {
                    for (const name of readdir(directory)) {
                        const path = join(directory, name);
                        if (isDirectory(path)) {
                            attrs.set(path, 0x10);
                            collect(path);
                        }
                    }
                };
                collect(root);
                attrs.set(ok, 0x30);
                attrs.set(join(root, 'switch'), 0x30);
                const fake = (path: string, newValue?: number): number => {
                    if (newValue !== undefined) attrs.set(path, newValue);
                    return attrs.get(path) ?? 0;
                };

                const plan = fixArchiveBits(root, { dryRun: true, attributes: fake });
                expect([plan.set, plan.cleared]).toStrictEqual([1, 1]);
                expect(attrs.get(nca)).toBe(0x10);
                const done = fixArchiveBits(root, { attributes: fake });
                expect([done.set, done.cleared, done.folders]).toStrictEqual([1, 1, 8]);
                expect([attrs.get(nca), attrs.get(ok), attrs.get(join(root, 'switch'))]).toStrictEqual([
                    0x30, 0x30, 0x10,
                ]);
                expect(fixArchiveBits(root, { attributes: fake }).set).toBe(0);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it('takes a non-FAT file system for what it is', () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-notfat-'));
            try {
                const refuses = (): number => {
                    const error = new Error('inappropriate ioctl') as Error & { code: string };
                    error.code = 'ENOTTY';
                    throw error;
                };
                expect(isFat(root, refuses)).toBe(false);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });
    });

    await describe('a job worker', async () => {
        await it('counts garbage pids as dead', () => {
            for (const pid of [null, 'x', 0, -1, 2 ** 40]) expect(pidAlive(pid)).toBe(false);
        });
    });
};

function exists(path: string): boolean {
    return existsSync(path);
}

function isDirectory(path: string): boolean {
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}
