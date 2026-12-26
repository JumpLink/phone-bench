// A bench that is played: phones, offers, a slow install and one that fails.
//
// `PHONE_BENCH_DEMO=1` selects it, for a look at every page without a phone.
// The plans come from the real `planInstall`, so the texts and checks are the
// real ones; only the releases, the reports and the phones are made up.

import {
    DEFAULT_SHARED_FOLDERS,
    InstallError,
    LINUX_RESERVE,
    evidenceHint,
    findProvider,
    matchPhone,
    offerOf,
    planInstall,
    requireConfirmation,
    requirePartitionConfirmation,
    requireReady,
    requireSharedFoldersConfirmation,
    requireTried,
    sharingProblems,
    sortOffers,
    stepText,
} from '@phone-bench/core';
import type {
    DiskEnds,
    Evidence,
    ImageFile,
    InstallPlan,
    InstallRecord,
    InstallStep,
    PhoneFacts,
    PhoneModel,
    PlannedPartition,
    Release,
    SharedFolder,
    SystemId,
    SystemInfo,
    SystemProvider,
    TestedInstall,
} from '@phone-bench/core';

import type { Bench, DetectedPhone, InstallOptions, StoredRecord, SystemsBackend } from './systems-api.js';

const model = (codename: string, vendor: string, name: string, ...aliases: string[]): PhoneModel => ({
    codename,
    vendor,
    name,
    aliases,
});

export const DEMO_MODELS: readonly PhoneModel[] = [
    model('fajita', 'OnePlus', '6T', 'OnePlus6T'),
    model('enchilada', 'OnePlus', '6', 'OnePlus6'),
    model('apollon', 'Xiaomi', 'Mi 10T Pro', 'apollo'),
    model('starlte', 'Samsung', 'Galaxy S9'),
    model('sargo', 'Google', 'Pixel 3a'),
    model('bonito', 'Google', 'Pixel 3a XL'),
    model('beryllium', 'Xiaomi', 'Poco F1'),
    model('axolotl', 'SHIFT', '6mq'),
    model('FP4', 'Fairphone', '4'),
    model('FP5', 'Fairphone', '5'),
];

const phone = (port: string, facts: PhoneFacts, problem?: string): DetectedPhone => ({
    port,
    facts,
    match: matchPhone(facts, DEMO_MODELS),
    ...(problem !== undefined && { problem }),
});

/** The phone with Linux and Android on it. */
const TWO_SYSTEMS = '1-9';
/** The same, but nobody has made a partition for the shared folders on it. */
const NO_SHARED = '1-10';

const PHONES: readonly DetectedPhone[] = [
    phone('1-1', {
        link: 'fastboot',
        serial: 'DEMO-SERIAL-1',
        names: ['fajita', 'OnePlus6T'],
        unlocked: true,
        currentSlot: 'a',
        slotCount: 2,
        batteryOk: true,
    }),
    phone('1-8', {
        link: 'adb',
        serial: 'DEMO-SERIAL-2',
        names: ['apollo'],
        unlocked: false,
        batteryOk: true,
        androidVersion: 12,
    }),
    phone('1-2', { link: 'fastboot', names: ['sargo'], unlocked: false, batteryOk: true }),
    phone(
        '1-3',
        { link: 'usb', names: [], manufacturer: 'Fairphone', model: 'FP5' },
        'the phone has not allowed USB debugging for this computer yet',
    ),
    phone('1-4', {
        link: 'fastboot',
        names: ['enchilada', 'fajita'],
        manufacturer: 'OnePlus',
        model: 'A6000',
    }),
    phone('1-5', { link: 'fastboot', names: ['sdm845'] }),
    phone('1-6', { link: 'adb', names: ['demo_phone'], manufacturer: 'Demo', model: 'Phone 1' }),
    phone('1-7', { link: 'adb', names: ['FP4'], batteryOk: true, androidVersion: 15 }),
    phone(TWO_SYSTEMS, {
        link: 'adb',
        names: ['apollon'],
        unlocked: true,
        batteryOk: true,
        androidVersion: 17,
    }),
    phone(NO_SHARED, {
        link: 'adb',
        names: ['apollon'],
        unlocked: true,
        batteryOk: true,
        androidVersion: 17,
    }),
];

const GIB = 2 ** 30;
/** What Linux and `shared` have together on the played phones, and what the files of Linux take. */
const DISK = { whole: 96 * GIB, used: 21 * GIB, blockSize: 4096 };
const DEMO_ENDS: DiskEnds = {
    sectorSize: DISK.blockSize,
    sectors: DISK.whole / DISK.blockSize,
    head: new Uint8Array(),
    tail: new Uint8Array(),
};
/** Both partitions, with `shared` cut from the end of Linux. */
function demoPartitions(shared: number): readonly PlannedPartition[] {
    const [end, cut] = [DISK.whole / DISK.blockSize, (DISK.whole - shared) / DISK.blockSize];
    return [
        { number: 35, name: 'linux', first: 0, last: cut - 1, bytes: DISK.whole - shared },
        ...(shared === 0 ? [] : [{ number: 36, name: 'shared', first: cut, last: end - 1, bytes: shared }]),
    ];
}

const file = (role: string, name: string, size: number): ImageFile => ({
    role,
    name,
    url: `https://example.org/demo/${name}`,
    size,
    check: { kind: 'sha256', sha256: 'a'.repeat(64) },
});

const FLASH: readonly InstallStep[] = [
    { kind: 'erase', partition: 'dtbo' },
    { kind: 'flash', partition: 'boot', file: 'boot', slot: 'active' },
    { kind: 'flash', partition: 'userdata', file: 'userdata' },
    { kind: 'reboot', to: 'system' },
];
const SIDELOAD: readonly InstallStep[] = [
    { kind: 'flash', partition: 'recovery', file: 'recovery' },
    {
        kind: 'person',
        text: () => 'Choose “Recovery mode” with the volume keys and press Power.',
        keys: ['volume-up', 'volume-down', 'power'],
        until: 'recovery',
    },
    { kind: 'person', text: () => 'In the recovery, choose “Factory reset”, then “Format data”.' },
    { kind: 'person', text: () => 'Choose “Apply update”, then “Apply from ADB”.', until: 'sideload' },
    { kind: 'sideload', file: 'zip' },
    { kind: 'reboot', to: 'system' },
];

interface Played {
    readonly info: SystemInfo;
    readonly phones: readonly string[];
    readonly notes?: readonly string[];
    readonly releases?: readonly (readonly [
        version: string,
        channel: string,
        date: string,
        variant?: string,
    ])[];
    readonly files?: readonly ImageFile[];
    readonly steps?: readonly InstallStep[];
    readonly results?: readonly TestedInstall['result'][];
}

const PLAYED: readonly Played[] = [
    {
        info: {
            id: 'lineageos',
            name: 'LineageOS',
            family: 'android',
            summary: () => 'Android without the extras of the manufacturer, with regular updates.',
            homepage: 'https://lineageos.org',
            guide: 'https://wiki.lineageos.org',
        },
        phones: ['fajita', 'enchilada', 'sargo', 'starlte', 'FP4', 'FP5'],
        releases: [
            ['23.0', 'nightly', '2026-12-20'],
            ['22.2', 'nightly', '2026-11-29'],
        ],
        files: [
            file('recovery', 'recovery.img', 100_663_296),
            file('zip', 'lineage-23.0-signed.zip', 1_240_000_000),
        ],
        steps: SIDELOAD,
        results: ['worked', 'worked'],
    },
    {
        info: {
            id: 'mobian',
            name: 'Mobian',
            family: 'linux',
            summary: () => 'Debian for phones, with the apps of the Linux desktop.',
            homepage: 'https://mobian-project.org',
            guide: 'https://wiki.debian.org/Mobian',
        },
        phones: ['fajita', 'enchilada', 'beryllium', 'axolotl', 'sargo'],
        releases: [
            ['20261221', 'weekly', '2026-12-21', 'phosh'],
            ['20261221', 'weekly', '2026-12-21', 'plasma-mobile'],
            ['13.0', 'stable', '2026-08-15', 'phosh'],
        ],
        files: [
            file('boot', 'mobian-sdm845.boot.img', 41_000_000),
            file('userdata', 'mobian-sdm845.rootfs.img', 1_600_000_000),
        ],
        steps: FLASH,
    },
    {
        info: {
            id: 'e-os',
            name: '/e/OS',
            family: 'android',
            summary: () => 'Android without Google, with its own cloud & app store.',
            homepage: 'https://e.foundation',
            guide: 'https://doc.e.foundation',
            installer: { name: '/e/OS Installer', url: 'https://e.foundation/installer/' },
        },
        phones: ['fajita', 'FP4', 'FP5', 'starlte'],
        notes: ['The install changes parts of the phone that the bench does not write to.'],
        results: ['worked', 'failed'],
    },
    {
        info: {
            id: 'ubuntu-touch',
            name: 'Ubuntu Touch',
            family: 'linux',
            summary: () => 'A Linux system of its own for phones, made by the UBports community.',
            homepage: 'https://ubuntu-touch.io',
            guide: 'https://docs.ubports.com',
            installer: { name: 'UBports Installer', url: 'https://devices.ubuntu-touch.io/installer/' },
        },
        phones: ['fajita', 'enchilada', 'sargo', 'bonito', 'FP4', 'axolotl'],
        notes: ['The project has its own installer, which knows the firmware each phone needs.'],
    },
    {
        info: {
            id: 'calyxos',
            name: 'CalyxOS',
            family: 'android',
            summary: () => 'Android with a focus on privacy and signed updates.',
            homepage: 'https://calyxos.org',
            guide: 'https://calyxos.org/install/',
        },
        phones: ['sargo', 'bonito', 'FP4', 'FP5', 'axolotl'],
        notes: ['The install locks the bootloader again, and the bench does not do that.'],
        results: ['failed'],
    },
];

function provider({
    info,
    phones,
    notes = [],
    releases = [],
    files = [],
    steps = [],
}: Played): SystemProvider {
    return {
        info,
        supports: ({ codename }) => phones.includes(codename),
        support: () => (releases.length > 0 ? 'automatic' : 'guided'),
        url: () => info.guide,
        notes: () => notes,
        sources: () => [],
        releases: ({ codename }) =>
            releases.map(([version, channel, date, variant]) => ({
                system: info.id,
                codename,
                version,
                channel,
                date,
                ...(variant !== undefined && { variant }),
                files,
            })),
        // The host restarts a running phone itself; nobody has to hold keys for that.
        steps: (_model, _release, { link }) =>
            link === 'adb' ? [{ kind: 'reboot', to: 'bootloader' }, ...steps] : steps,
    };
}
const PROVIDERS = PLAYED.map(provider);

/** The reports are made up like the phones, so they are not in the real list. */
function evidence(system: SystemId, codename: string): Evidence {
    const results = PLAYED.find(({ info }) => info.id === system)?.results ?? [];
    const reports = results.map((result, at) => ({
        system,
        codename,
        version: 'demo',
        date: `2026-11-${10 + at}`,
        result,
        ...(result === 'failed' && { note: 'The phone stays at the logo.' }),
    }));
    if (reports.length === 0) return { kind: 'untested' };
    const worked = results.filter((result) => result === 'worked').length;
    return { kind: worked === results.length ? 'worked' : worked === 0 ? 'failed' : 'mixed', reports };
}

const record = (
    system: SystemId,
    codename: string,
    startedAt: string,
    failed?: { readonly step: number; readonly error: string },
): StoredRecord => ({
    id: `${startedAt}-${system}`,
    secrets: ['DEMO-SERIAL-1'],
    record: {
        planId: '0123456789',
        system,
        codename,
        version: 'demo',
        channel: 'stable',
        startedAt,
        result: failed === undefined ? 'done' : 'failed',
        ...(failed !== undefined && { failedStep: failed.step, error: failed.error }),
        steps: FLASH.map((step, at) => ({
            text: stepText(step),
            result:
                failed === undefined || at + 1 < failed.step
                    ? 'done'
                    : at + 1 === failed.step
                      ? 'failed'
                      : 'skipped',
            seconds: 4,
        })),
        tools: { fastboot: '35.0.2' },
    },
});

/** `pace` is the length of one beat in milliseconds; the tests play without waiting. */
export function demoSystems(pace = 700): SystemsBackend {
    const beat = (count = 1): Promise<void> => new Promise((resolve) => setTimeout(resolve, pace * count));
    const records: StoredRecord[] = [
        record('lineageos', 'enchilada', '2026-12-12T10:00:00Z'),
        record('mobian', 'beryllium', '2026-11-30T18:30:00Z', { step: 1, error: 'FAILED (remote: unknown)' }),
    ];

    const shared = new Map<string, readonly SharedFolder[]>([[TWO_SYSTEMS, DEFAULT_SHARED_FOLDERS]]);
    /** The size of the partition `shared`, on the phones with two systems. */
    const disks = new Map([
        [TWO_SYSTEMS, 20 * GIB],
        [NO_SHARED, 0],
    ]);
    const sharedBytes = (port: string): number => {
        const bytes = disks.get(port);
        if (bytes === undefined) throw new InstallError('this demo phone has no Linux beside its Android');
        return bytes;
    };

    const stopIfAsked = (cancelled: InstallOptions['cancelled']): void => {
        if (cancelled?.() === true) throw new InstallError('the install was cancelled');
    };

    async function download(plan: InstallPlan, { onEvent, cancelled }: InstallOptions): Promise<void> {
        for (const { name, size = 0 } of plan.release.files) {
            for (let part = 1; part <= 5; part++) {
                stopIfAsked(cancelled);
                onEvent?.({ kind: 'download', file: name, received: (size * part) / 5, total: size });
                await beat();
            }
            onEvent?.({ kind: 'verify', file: name });
            await beat();
        }
        stopIfAsked(cancelled);
    }

    /** Waits for the person, who may also cancel before the first write. */
    async function answered(index: number, options: InstallOptions, wrote: boolean): Promise<void> {
        let done = false;
        const answer = Promise.resolve(options.personDone?.(index)).then(() => (done = true));
        while (!done) {
            if (!wrote) stopIfAsked(options.cancelled);
            await Promise.race([answer, beat()]);
        }
    }

    return {
        computer: () => ({}),
        phones: async () => PHONES,
        backup: async (_port, onPart) => {
            const partitions = ['modemst1', 'modemst2', 'persist'];
            for (const [index, partition] of partitions.entries()) {
                onPart?.(partition, index, partitions.length);
                await beat(3);
            }
            const parts = partitions.map((partition) => ({
                partition,
                kind: partition === 'persist' ? ('calibration' as const) : ('radio' as const),
                bytes: 2_097_152,
                sha256: 'a'.repeat(64),
                empty: false,
                changing: false,
            }));
            return {
                id: 'demo',
                path: '/demo/backups/demo',
                backup: {
                    codename: 'demo',
                    serial: '',
                    createdAt: new Date().toISOString(),
                    parts,
                    failed: [],
                },
            };
        },
        capture: async (_port, onPart) => {
            const images = [
                { partition: 'boot', kind: 'start' as const, bytes: 134_217_728, sha256: 'a'.repeat(64) },
                { partition: 'vendor', kind: 'drivers' as const, bytes: 746_885_120, sha256: 'b'.repeat(64) },
                { partition: 'modem', kind: 'firmware' as const, bytes: 469_762_048, sha256: 'c'.repeat(64) },
            ];
            for (const [index, { partition }] of images.entries()) {
                onPart?.(partition, index, images.length);
                await beat(3);
            }
            return {
                id: 'demo',
                path: '/demo/captures/demo',
                capture: {
                    codename: 'demo',
                    system: 'Android 15',
                    drivers: '',
                    createdAt: new Date().toISOString(),
                    root: true,
                    images,
                    facts: ['device-tree.dtb', 'chips.txt', 'sensors.txt'],
                    missing: [{ name: 'memory-map.txt', error: 'Permission denied' }],
                },
            };
        },
        captures: () => [],
        planTry: async () => {
            throw new InstallError('the demo starts no images');
        },
        tryBoot: async () => {
            throw new InstallError('the demo starts no images');
        },
        planPackage: async () => {
            throw new InstallError('the demo installs no files');
        },
        installPackage: async () => {
            throw new InstallError('the demo installs no files');
        },
        planAndroidUpdate: async () => {
            throw new InstallError('the demo has no phone with two systems');
        },
        updateAndroid: async () => {
            throw new InstallError('the demo has no phone with two systems');
        },
        sharedFolders: async (port) => {
            await beat(2);
            const { facts } = PHONES.find((one) => one.port === port) as DetectedPhone;
            if (facts.link !== 'adb') throw new InstallError('the demo reads this only from Android');
            const partition = (disks.get(port) ?? 0) > 0;
            return {
                partition,
                folders: partition ? (shared.get(port) ?? []) : [],
                android: partition ? 'current' : 'none',
                problems: sharingProblems({ partition, view: true, vbmetaFlags: 3 }),
            };
        },
        planSharedFolders: async (wanted, { port }, { folders, rom }) => {
            await beat(2);
            const sha256 = 'a'.repeat(64);
            return {
                model: wanted,
                port,
                folders,
                ...(rom !== undefined && {
                    rom: { file: rom, sha256, checked: false, updaterSha256: sha256 },
                }),
                recovery: 'recovery.img',
                recoverySha256: sha256,
                recoveryGiven: false,
                backedUp: true,
            };
        },
        shareFolders: async (plan, { confirm, onEvent }) => {
            requireSharedFoldersConfirmation(plan, confirm);
            for (const kind of ['bootloader', 'open', 'run', 'restart'] as const) {
                onEvent?.({ kind });
                await beat(3);
            }
            shared.set(plan.port, plan.folders);
            return { partition: true, folders: plan.folders, android: 'current', problems: [] };
        },
        sharedPartition: async (port) => {
            await beat(2);
            const bytes = sharedBytes(port);
            return {
                sectorSize: DISK.blockSize,
                partitions: demoPartitions(bytes),
                room: {
                    bytes: DISK.whole - bytes,
                    used: DISK.used,
                    ...(bytes === 0 && { largestShared: DISK.whole - DISK.used - LINUX_RESERVE }),
                },
                problems: [],
            };
        },
        brokenPartition: async () => undefined,
        partitionWayBack: async (_codename, port) => {
            const bytes = sharedBytes(port);
            const [linux, had] = [demoPartitions(0)[0], demoPartitions(bytes)[1]];
            if (linux === undefined || had === undefined) throw new InstallError('nothing to take back');
            return {
                linux,
                linuxNow: { ...DISK, bytes: DISK.whole - bytes },
                shared: had,
                lost: 3 * GIB,
                brokeOff: false,
            };
        },
        planPartitionChange: async (wanted, { port }, { bytes }) => {
            await beat(2);
            requireTried(wanted);
            const now = sharedBytes(port);
            const make = bytes !== undefined;
            if (make === now > 0) throw new InstallError('the demo phone is not made for this change');
            const [linux, added] = demoPartitions(bytes ?? 0);
            const had = make ? added : demoPartitions(now)[1];
            return {
                model: wanted,
                port,
                change: make ? 'make' : 'undo',
                ...(make && { wanted: bytes }),
                from: DEMO_ENDS,
                to: DEMO_ENDS,
                fromSha256: 'a'.repeat(64),
                toSha256: 'b'.repeat(64),
                linux: linux as PlannedPartition,
                ...(had !== undefined && { shared: had }),
                linuxNow: { ...DISK, bytes: DISK.whole - now },
                linuxBlocks: (linux as PlannedPartition).bytes / DISK.blockSize,
                ...(!make && { lost: 3 * GIB }),
                brokeOff: false,
                guid: '00000000-0000-4000-8000-000000000000',
                recovery: 'recovery.img',
                recoverySha256: 'a'.repeat(64),
                recoveryGiven: false,
                backedUp: true,
            };
        },
        changePartition: async (plan, { confirm, onEvent }) => {
            requirePartitionConfirmation(plan, confirm);
            const open = ['bootloader', 'open', 'run'] as const;
            const kinds =
                plan.change === 'make'
                    ? ([...open, 'resize', 'table', ...open, 'format', 'restart'] as const)
                    : ([...open, 'table', ...open, 'resize', 'restart'] as const);
            for (const kind of kinds) {
                onEvent?.({ kind });
                await beat(3);
            }
            const made = plan.change === 'make' ? (plan.shared?.bytes ?? 0) : 0;
            disks.set(plan.port, made);
            shared.set(plan.port, []);
            return { saved: '/demo/partition-tables/demo' };
        },
        keptLog: async () => {
            throw new InstallError('the demo has no logs');
        },
        captureLinux: async () => {
            throw new InstallError('the demo has no phone with Linux');
        },
        captureRelease: async () => {
            throw new InstallError('the demo has no downloads');
        },
        offers: async (wanted) => {
            await beat();
            const offers = PROVIDERS.filter((entry) => entry.supports(wanted)).map((entry) => ({
                ...offerOf(entry, wanted, new Map()),
                evidence: evidence(entry.info.id, wanted.codename),
            }));
            return {
                offers: sortOffers(offers),
                problems: [{ system: 'grapheneos', error: 'the server does not answer' }],
            };
        },
        plan: (wanted, release: Release, facts) => {
            const from = findProvider(PROVIDERS, release.system);
            if (from === undefined) throw new InstallError('this system is not in the demo');
            const plan = planInstall(from, wanted, release, facts);
            const known = evidence(release.system, wanted.codename);
            return {
                ...plan,
                evidence: known,
                warnings: plan.warnings.map((text) =>
                    text === evidenceHint(plan.evidence) ? evidenceHint(known) : text,
                ),
            };
        },
        install: async (plan, options) => {
            const { onEvent } = options;
            requireConfirmation(plan, options.port, options.confirm);
            const target = PHONES.find(({ port }) => port === options.port);
            if (target === undefined) throw new InstallError('the phone is gone');
            requireReady(plan, target.match, target.facts);
            const startedAt = new Date().toISOString();
            await download(plan, options);
            onEvent?.({ kind: 'ready' });
            await beat();

            let wrote = false;
            const failsAt = plan.release.system === 'mobian' ? 3 : undefined;
            const steps: InstallRecord['steps'][number][] = [];
            for (const [index, step] of plan.steps.entries()) {
                const text = stepText(step);
                if (failsAt !== undefined && index + 1 > failsAt) {
                    steps.push({ text, result: 'skipped', seconds: 0 });
                    continue;
                }
                if (step.kind === 'person') {
                    onEvent?.({ kind: 'person', index, text, waits: step.until !== undefined });
                    if (step.until === undefined) await answered(index, options, wrote);
                    else await beat(5);
                } else {
                    if (!wrote) stopIfAsked(options.cancelled);
                    wrote ||= step.kind !== 'reboot';
                    onEvent?.({ kind: 'step', index, text });
                    await beat(4);
                }
                const failed = index + 1 === failsAt;
                steps.push({ text, result: failed ? 'failed' : 'done', seconds: 3 });
                if (!failed) onEvent?.({ kind: 'step-done', index });
            }
            const { system, codename, version, channel, variant } = plan.release;
            const stored: StoredRecord = {
                id: startedAt,
                secrets: [target.facts.serial ?? ''],
                record: {
                    planId: plan.id,
                    system,
                    codename,
                    version,
                    channel,
                    ...(variant !== undefined && { variant }),
                    startedAt,
                    result: failsAt === undefined ? 'done' : 'failed',
                    ...(failsAt !== undefined && {
                        failedStep: failsAt,
                        error: "Sending sparse 'userdata' 3/12 (262140 KB)\nFAILED (Write to device failed (no link))",
                    }),
                    steps,
                    tools: { fastboot: '35.0.2' },
                },
            };
            records.unshift(stored);
            return stored;
        },
        records: () => records,
    };
}

export const demoBench = (): Bench => ({
    systems: PLAYED.map(({ info }) => info),
    backend: demoSystems(),
    models: DEMO_MODELS,
    unlock: async () => {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        return { unlocked: true, text: 'This is a demo: no phone was unlocked.' };
    },
    demo: true,
});
