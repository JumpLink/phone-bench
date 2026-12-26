// Finding a phone's systems and installing one: with a fake phone behind fake
// fastboot and adb programs, a sysfs made of files and a real server on loopback.

import { describe, expect, it } from '@gjsify/unit';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';
import { execFileSync } from 'node:child_process';
import {
    chmodSync,
    closeSync,
    copyFileSync,
    existsSync,
    ftruncateSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

import {
    PartitionChangeFailed,
    ANDROID_FILES,
    DEFAULT_SHARED_FOLDERS,
    androidPackage,
    androidUpdateConfirmation,
    androidUpdateQuestion,
    openBootImage,
    installConfirmation,
    packageConfirmation,
    packageQuestion,
    planInstall,
    questionText,
    sharedFoldersConfirmation,
    sharedFoldersQuestion,
    concatBytes,
    partitionConfirmation,
    partitionNamed,
    partitionQuestion,
    readExt4,
    readPartitionTable,
    LINUX_TYPE,
    tryConfirmation,
} from '@phone-bench/core';
import type { DiskEnds } from '@phone-bench/core';
import type {
    Check,
    ImageFile,
    InstallPlan,
    InstallStep,
    PhoneFacts,
    PhoneModel,
    PinnedKeyData,
    Release,
    SystemProvider,
} from '@phone-bench/core';

import { httpStream } from './http.js';
import { finishJob } from './jobs.js';
import { makeZip, zipEntries, zipMember } from './zip.js';
import type { JobSpec } from './jobs.js';
import { emptyFile, partition, phoneTable, piece } from './partition-table.spec.js';
import { hasAllPrograms } from './syringe.js';
import { runProgram, runProgramAsync } from './program.js';
import type { ProgramResult } from './program.js';
import { listUsb, peerPort } from './sysfs-usb.js';
import {
    choosePlan,
    runPlan,
    systemBackup,
    systemBootForRecovery,
    systemBootCheck,
    systemCapture,
    systemCompare,
    systemFiles,
    systemHardware,
    systemOffers,
    systemPhones,
    systemReport,
    systemShareFolders,
    systemUpdateAndroid,
    systemUpdateAndroidPlan,
    systemSharedFolders,
    systemSharedFoldersPlan,
    systemSharedPartition,
    systemPartitionPlan,
    systemPartitionWayBack,
    systemChangePartition,
    systemCaptureLinux,
    systemPortState,
    systemTry,
    systemTryLog,
    systemTryPlan,
    systemZip,
    systemZipPlan,
} from './systems/actions.js';
import type { PlanRecord } from './systems/actions.js';
import { parseAdbDevices } from './systems/adb.js';
import { listBackups } from './systems/backup.js';
import { parsePartitions } from './systems/partitions.js';
import type { InstallEvent, InstallOptions, PartitionChangeRequest } from './systems/api.js';
import { keepAwake, readComputer } from './systems/computer.js';
import { realSystems } from './systems/backend.js';
import { SPARE_BYTES, checksumFor } from './systems/download.js';
import { sha256Text } from './systems/files.js';
import {
    continueSystemJob,
    sharedFoldersWorker,
    startUpdateAndroid,
    updateAndroidWorker,
    startSharedFolders,
    startPartitionChange,
    sharedPartitionWorker,
    startSystemInstall,
    startSystemZip,
    systemWorker,
    zipWorker,
} from './systems/job.js';
import type { SystemsSeams } from './systems/seams.js';

const SERIAL = 'FAKE00SERIAL1';
const ADB_KEY = `${'K'.repeat(700)} me@example`;
const ORIGIN = 'https://example.org';

const fajita: PhoneModel = { codename: 'fajita', vendor: 'OnePlus', name: '6T', aliases: ['OnePlus6T'] };
const enchilada: PhoneModel = { codename: 'enchilada', vendor: 'OnePlus', name: '6', aliases: [] };

const answer = (stdout = '', stderr = '', status = 0): ProgramResult => ({
    ok: status === 0,
    status,
    stdout,
    stderr,
});

type Link = PhoneFacts['link'];

/** The same command with its paths on the disk of the fake phone, where no path is a device. */
const onDisk = (disk: string, command: string): string =>
    `PATH=${disk}/bin:$PATH; ${command
        .replaceAll('/dev/block/by-name/', `${disk}/`)
        .replaceAll('/dev/block/mapper/', `${disk}/`)
        .replaceAll('/mnt/', `${disk}/mnt/`)
        .replaceAll('/proc/filesystems', `${disk}/filesystems`)
        .replaceAll('[ -b ', '[ -e ')}`;

const GIB = 2 ** 30;

/** What the phone says other than its disk does. */
interface DiskChange {
    readonly start?: number;
    readonly shared?: string;
    readonly superblock?: Uint8Array;
    readonly minimum?: string;
}

/** One phone in one socket, as sysfs, fastboot and adb show it. */
class FakePhone {
    /** What the shell answers, by the start of a command; `root` for root only. */
    readonly answers: {
        readonly start: string;
        readonly root?: boolean;
        readonly says: string | Uint8Array;
    }[] = [];
    link: Link = 'fastboot';
    serial = SERIAL;
    codename = 'fajita';
    manufacturer = '';
    vars: Record<string, string> = { unlocked: 'yes', 'battery-soc-ok': 'yes', 'current-slot': 'a' };
    adbState = '';
    androidLock = '0';
    recoveryLog = '';
    sideload: ProgramResult = answer('Total xfer: 1.00x');
    afterSideload: () => void = () => this.plug('recovery');
    /** What a restart does; it returns the new link, or undefined for a phone that stays away. */
    onReboot: (to: string) => Link | undefined = (to) =>
        to === 'bootloader' ? 'fastboot' : to === 'recovery' ? 'recovery' : 'usb';
    /** What a started image does. */
    onBoot: () => ProgramResult = () => this.reboot('recovery');
    private later: { readonly at: number; readonly act: () => void }[] = [];
    /** The bootloader never answers. */
    silent = false;
    readonly log: string[] = [];
    /** How the phone gives root, and what is in its partitions then. */
    root: 'none' | 'adb' | 'su' = 'none';
    readonly partitions = new Map<string, Uint8Array>();
    /** Runs after a partition was read. */
    afterRead: (partition: string) => void = () => undefined;
    /** An answer that comes before all others, by the words behind `-s <serial>`. */
    adbSays: (line: string, output?: string) => ProgramResult | undefined = () => undefined;
    private adbIsRoot = false;
    /** The image that was started from memory last. */
    booted = new Uint8Array();
    /** The directory that stands for `/tmp/phone-bench` of the phone. */
    memory = '';
    freeMemory = 4_000_000;
    /** What the installer of a zip does to the partitions; the shell knows none of them. */
    onInstaller: () => void = () => undefined;
    /** Runs before the bench writes a partition; false loses the write. */
    onWrite: (partition: string) => boolean = () => true;
    /** The directory that stands for the disk of the phone, with programs that mount without root. */
    disk = '';
    private address = 1;
    private back: { at: number; link: Link } | undefined;

    constructor(
        readonly sysfs: string,
        public port = '1-2',
        private readonly now: () => number = () => 0,
    ) {}

    plug(link: Link = this.link): void {
        this.unplug();
        this.link = link;
        this.address += 1;
        const write = (directory: string, files: Record<string, string>): void => {
            mkdirSync(join(this.sysfs, directory), { recursive: true });
            for (const [name, text] of Object.entries(files)) {
                writeFileSync(join(this.sysfs, directory, name), `${text}\n`);
            }
        };
        write(this.port, {
            idVendor: '18d1',
            idProduct: 'd00d',
            busnum: this.port.split('-')[0] as string,
            devnum: String(this.address),
            serial: this.serial,
            product: 'Android',
            manufacturer: this.manufacturer,
        });
        if (link === 'usb') write(`${this.port}:1.0`, { interface: 'MTP' });
        else {
            write(`${this.port}:1.0`, {
                bInterfaceClass: 'ff',
                bInterfaceSubClass: '42',
                bInterfaceProtocol: link.startsWith('fastboot') ? '03' : '01',
            });
        }
    }

    unplug(): void {
        for (const name of [this.port, `${this.port}:1.0`]) {
            rmSync(join(this.sysfs, name), { recursive: true, force: true });
        }
    }

    /** A gadget of a system that speaks neither adb nor fastboot. */
    plugGadget(idProduct: string, product: string): void {
        this.plug('usb');
        rmSync(join(this.sysfs, `${this.port}:1.0`), { recursive: true });
        writeFileSync(join(this.sysfs, this.port, 'idProduct'), idProduct);
        writeFileSync(join(this.sysfs, this.port, 'product'), product);
    }

    /** Lets something happen some seconds from now. */
    after(seconds: number, act: () => void): void {
        this.later.push({ at: this.now() + seconds * 1000, act });
    }

    /** Brings a restarting phone back when its time has come. */
    tick(): void {
        const due = this.later.filter(({ at }) => at <= this.now());
        this.later = this.later.filter(({ at }) => at > this.now());
        for (const { act } of due) act();
        if (this.back !== undefined && this.now() >= this.back.at) {
            const { link } = this.back;
            this.back = undefined;
            this.plug(link);
        }
    }

    private reboot(to: string): ProgramResult {
        const link = this.onReboot(to);
        this.unplug();
        if (link !== undefined) this.back = { at: this.now() + 12_000, link };
        return answer();
    }

    get attached(): boolean {
        return existsSync(join(this.sysfs, this.port));
    }

    fastboot(args: readonly string[]): ProgramResult {
        if (args[0] === '--version') return answer('fastboot version 37.0.3-1\nInstalled as x');
        if (args[0] === 'devices') {
            return answer(
                this.attached && this.link.startsWith('fastboot')
                    ? `${this.serial.padEnd(22)} fastboot usb:${this.port}\n`
                    : '',
            );
        }
        if (args[0] !== '-s' || ![this.serial, `usb:${this.port}`].includes(args[1] ?? '')) {
            return answer('', '< waiting for device >', -1);
        }
        const [verb, name = ''] = args.slice(2);
        if (verb === 'getvar') {
            if (this.silent) return answer('', 'timed out', -1);
            const value = name === 'product' ? this.codename : this.vars[name];
            return value === undefined
                ? answer('', `getvar:${name} FAILED (remote: 'unknown variable')`, 1)
                : answer('', `${name}: ${value}\nFinished. Total time: 0.001s`);
        }
        this.log.push(
            args
                .slice(2)
                .map((word) => word.replace(/.*\/(?=[^/]*$)/, ''))
                .join(' '),
        );
        if (verb === 'reboot') return this.reboot(name || 'system');
        if (verb === 'boot') {
            this.booted = new Uint8Array(readFileSync(name));
            return this.onBoot();
        }
        return answer('', 'OKAY');
    }

    /** What root may do; undefined for everything else. */
    private asRoot(verb: string, line: string, output?: string): ProgramResult | undefined {
        if (verb === 'root') {
            if (this.root !== 'adb') return answer('adbd cannot run as root in production builds\n');
            this.adbIsRoot = true;
            this.log.push('root');
            return answer('restarting adbd as root\n');
        }
        if (verb === 'unroot') {
            this.adbIsRoot = false;
            this.log.push('unroot');
            return answer('restarting adbd as non root\n');
        }
        const inner = /^su -c '([^']*)'$/.exec(line)?.[1];
        if (inner !== undefined && this.root !== 'su')
            return answer('', 'su: inaccessible or not found', 127);
        const command = inner ?? line;
        const allowed = this.adbIsRoot || inner !== undefined;
        if (command === 'id -u') return answer(allowed ? '0\n' : '2000\n');
        if (command.startsWith('cat /proc/partitions')) {
            const names = [...this.partitions.keys()];
            const size = (name: string): number => (this.partitions.get(name)?.length ?? 0) / 1024;
            return answer(
                [
                    'major minor  #blocks  name',
                    '',
                    ...names.map((name, at) => `   8  ${at}  ${size(name)} sda${at}`),
                    '/dev/block/by-name/:',
                    ...names.map(
                        (name, at) =>
                            `lrwxrwxrwx 1 root root 15 1970-07-16 01:15 ${name} -> /dev/block/sda${at}`,
                    ),
                ].join('\n'),
            );
        }
        const known = this.answers.find(({ start }) => command.startsWith(start));
        if (known !== undefined) {
            const says = known.root === true && !allowed ? new Uint8Array() : known.says;
            if (output === undefined) return answer(String(says));
            writeFileSync(output, says, { mode: 0o600 });
            return answer();
        }
        const [, tool, at] = /^(cat|sha256sum) \/dev\/block\/sda(\d+)$/.exec(command) ?? [];
        if (tool === undefined) return undefined;
        if (!allowed) return answer('', 'Permission denied', 1);
        const name = [...this.partitions.keys()][Number(at)] ?? '';
        const bytes = this.partitions.get(name) ?? new Uint8Array();
        if (tool === 'sha256sum') return answer(`${sha256Of(bytes)}  /dev/block/sda${at}\n`);
        writeFileSync(output as string, bytes, { mode: 0o600 });
        this.afterRead(name);
        return answer();
    }

    adb(args: readonly string[], output?: string): ProgramResult {
        const early = this.adbSays(args.slice(2).join(' '), output);
        if (early !== undefined) return early;
        if (args[0] === 'version') return answer('Android Debug Bridge version 1.0.41\nVersion 37.0.0-1\n');
        if (args[0] === 'kill-server') {
            this.log.push('kill-server');
            return answer();
        }
        if (args[0] === 'devices') {
            const state = this.adbState || (this.link === 'adb' ? 'device' : this.link);
            const on = this.attached && ['adb', 'recovery', 'sideload'].includes(this.link);
            return answer(
                `List of devices attached\n${
                    on
                        ? `${this.serial} ${state} usb:${this.port} device:${this.codename} transport_id:1\n`
                        : ''
                }`,
            );
        }
        const [verb, ...rest] = args.slice(2);
        if (verb === 'shell' && rest[0] === 'getprop') {
            return answer(
                `[ro.product.device]: [${this.codename}]\n[ro.product.model]: [ONEPLUS A6013]\n[ro.build.version.release]: [11]\n[ro.boot.flash.locked]: [${this.androidLock}]\n[ro.boot.slot_suffix]: [_b]\n`,
            );
        }
        const asRoot = this.asRoot(verb ?? '', rest.join(' '), output);
        if (asRoot !== undefined) return asRoot;
        const line = rest.join(' ');
        if (this.disk !== '' && verb === 'shell' && line.includes('/dev/block/by-name/shared')) {
            if (!this.adbIsRoot) return answer('', 'Permission denied', 1);
            return runProgram(['sh', '-c', onDisk(this.disk, line)]);
        }
        if (this.disk !== '' && line.startsWith('sha256sum /system/')) {
            const { stdout } = runProgram([
                'sh',
                '-c',
                line.replaceAll('/system/', `${this.disk}/system/system/`),
            ]);
            return answer(stdout.replaceAll(`${this.disk}/system/system/`, '/system/'));
        }
        if (verb === 'shell' && line === 'df -k /tmp') {
            return answer(
                `Filesystem 1K-blocks Used Available Use% Mounted on\ntmpfs 9000000 0 ${this.freeMemory} 1% /tmp\n`,
            );
        }
        if (this.memory !== '' && /\/tmp\/phone-bench(?![-\w])/.test(line)) {
            if (!this.adbIsRoot) return answer('', 'Permission denied', 1);
            if (verb === 'push') {
                this.log.push('push');
                writeFileSync(join(this.memory, basename(rest[1] ?? '')), readFileSync(rest[0] ?? ''));
                return answer('1 file pushed');
            }
            const [, at] = /^dd if=\/tmp\/phone-bench\/image of=\/dev\/block\/sda(\d+) /.exec(line) ?? [];
            if (at !== undefined) {
                const name = [...this.partitions.keys()][Number(at)] ?? '';
                this.log.push(`write ${name}`);
                if (this.onWrite(name)) {
                    this.partitions.set(name, new Uint8Array(readFileSync(join(this.memory, 'image'))));
                }
                return answer();
            }
            if (line.includes('./update-binary')) this.onInstaller();
            return runProgram(['sh', '-c', line.replaceAll('/tmp/phone-bench', this.memory)]);
        }
        if (verb === 'shell') return answer(this.recoveryLog);
        this.log.push([verb, ...rest].join(' ').replace(/ \/.*\//, ' '));
        if (verb === 'reboot') return this.reboot(rest[0] ?? 'system');
        if (verb === 'sideload') {
            this.afterSideload();
            return this.sideload;
        }
        return answer('', 'unknown', 1);
    }
}

type Served = Uint8Array | string | ((message: Soup.ServerMessage) => void);

/** Serves files on loopback; `https://example.org` stands for it. */
class FakeSite {
    readonly requests: string[] = [];
    readonly files = new Map<string, Served>();
    private readonly server = new Soup.Server({});
    private readonly base: string;

    constructor() {
        this.server.add_handler(null, (_server, message, path) => {
            const range = message.get_request_headers().get_one('Range');
            this.requests.push(range === null ? path : `${path} ${range}`);
            const file = this.files.get(path);
            if (file === undefined) message.set_status(404, null);
            else if (typeof file === 'function') file(message);
            else {
                // Soup cuts the body itself when the request has a range.
                message.set_status(200, null);
                message
                    .get_response_body()
                    .append(typeof file === 'string' ? new TextEncoder().encode(file) : file);
            }
        });
        this.server.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY);
        this.base = `http://127.0.0.1:${this.server.get_uris()[0]?.get_port()}`;
    }

    readonly http: typeof httpStream = (url, headers) => httpStream(url.replace(ORIGIN, this.base), headers);

    close(): void {
        this.server.disconnect();
    }
}

const BOOT = 'the boot image';
const USERDATA = 'the data '.repeat(200_000);

const image = (role: string, body: string, extra: Partial<ImageFile> = {}): ImageFile => ({
    role,
    name: `${role}.img`,
    url: `${ORIGIN}/${role}.img`,
    size: body.length,
    check: { kind: 'sha256', sha256: sha256Text(body) },
    ...extra,
});
const releaseOf = (files: readonly ImageFile[]): Release => ({
    system: 'mobian',
    codename: 'fajita',
    version: '2026.12',
    channel: 'stable',
    date: '2026-12-01',
    files,
});
const FILES = [image('boot', BOOT), image('userdata', USERDATA)];

const flashBoot: InstallStep = { kind: 'flash', partition: 'boot', file: 'boot', slot: 'all' };
const flashData: InstallStep = { kind: 'flash', partition: 'userdata', file: 'userdata' };
const toBootloader: InstallStep = { kind: 'reboot', to: 'bootloader' };
const toSystem: InstallStep = { kind: 'reboot', to: 'system' };

const provider = (
    steps: readonly InstallStep[],
    files: readonly ImageFile[] = FILES,
    extra: Partial<SystemProvider> = {},
): SystemProvider => ({
    info: {
        id: 'mobian',
        name: 'Mobian',
        family: 'linux',
        summary: () => 'Debian for phones',
        homepage: ORIGIN,
        guide: `${ORIGIN}/guide`,
    },
    supports: ({ codename }) => codename === 'fajita',
    support: () => 'automatic',
    url: () => `${ORIGIN}/fajita`,
    notes: () => [],
    sources: () => [{ url: `${ORIGIN}/index` }],
    releases: () => [releaseOf(files)],
    steps: () => steps,
    ...extra,
});

interface Bench {
    readonly root: string;
    readonly phone: FakePhone;
    readonly site: FakeSite;
    readonly leases: string[];
    readonly events: InstallEvent[];
    readonly seams: Partial<SystemsSeams>;
    system(more?: Partial<SystemsSeams>): ReturnType<typeof realSystems>;
    plan(steps: readonly InstallStep[], files?: readonly ImageFile[]): InstallPlan;
    install(
        plan: InstallPlan,
        options?: Partial<InstallOptions>,
        more?: Partial<SystemsSeams>,
    ): ReturnType<ReturnType<typeof realSystems>['install']>;
}

async function onBench(work: (bench: Bench) => Promise<void>): Promise<void> {
    const root = mkdtempSync(join(tmpdir(), 'phone-bench-systems-'));
    const sysfs = join(root, 'sysfs');
    mkdirSync(sysfs);
    const site = new FakeSite();
    let time = 0;
    const phone = new FakePhone(sysfs, '1-2', () => time);
    phone.plug();
    site.files.set('/index', 'index');
    site.files.set('/boot.img', BOOT);
    site.files.set('/userdata.img', USERDATA);
    const leases: string[] = [];
    const events: InstallEvent[] = [];
    const seams: Partial<SystemsSeams> = {
        run: async (argv, options) => {
            const [program, ...args] = argv;
            if (program === 'fastboot') return phone.fastboot(args);
            if (program === 'adb') {
                const path = options?.stdoutPath;
                const result = phone.adb(args, path);
                if (path !== undefined && !existsSync(path)) writeFileSync(path, result.stdout);
                return result;
            }
            return runProgramAsync(argv, options);
        },
        http: site.http,
        clock: {
            now: () => time,
            sleep: async (ms) => {
                time += ms;
                phone.tick();
            },
        },
        sysfsRoot: sysfs,
        classRoot: join(root, 'class'),
        hold: () => ({ firstLine: 'held', release: () => {} }),
        models: [fajita, enchilada],
        providers: [],
        keys: {},
        cacheRoot: join(root, 'cache'),
        recordsRoot: join(root, 'records'),
        backupsRoot: join(root, 'backups'),
        capturesRoot: join(root, 'captures'),
        triesRoot: join(root, 'tries'),
        knownHostsRoot: join(root, 'known'),
        freeBytes: () => 1e12,
        lease: async (id, _purpose, job) => {
            leases.push(id);
            return job();
        },
        leaseHolder: () => null,
        anyLeaseHeld: () => false,
        adbServerRunning: async () => true,
        adbKey: () => ADB_KEY,
    };
    const system = (more: Partial<SystemsSeams> = {}) => realSystems({ ...seams, ...more });
    try {
        await work({
            root,
            phone,
            site,
            leases,
            events,
            seams,
            system,
            plan: (steps, files = FILES) =>
                planInstall(provider(steps, files), fajita, releaseOf(files), {
                    link: 'fastboot',
                    names: ['fajita'],
                }),
            install: (plan, options = {}, more = {}) =>
                system(more).install(plan, {
                    port: '1-2',
                    confirm: installConfirmation(plan, '1-2'),
                    onEvent: (event) => void events.push(event),
                    ...options,
                }),
        });
    } finally {
        site.close();
        rmSync(root, { recursive: true, force: true });
    }
}

/** The plan for a phone that runs Android when the install begins. */
const fromAndroid = (): InstallPlan =>
    planInstall(provider([flashBoot, flashData]), fajita, releaseOf(FILES), {
        link: 'adb',
        names: ['fajita'],
    });

/** Makes port 1-2 one of USB 3 whose other name is 2-2. */
function usb3Port(sysfs: string): string {
    mkdirSync(join(sysfs, '1-2', 'port'));
    const link = join(sysfs, '1-2', 'port', 'peer');
    symlinkSync('../../../usb2/2-0:1.0/usb2-port2', link);
    return link;
}

/** The message a promise fails with; empty when it does not. */
/** Writes files below `root`, one directory with its attributes at a time. */
const classFiles =
    (root: string) =>
    (directory: string, attributes: Readonly<Record<string, string>> = {}): void => {
        mkdirSync(join(root, directory), { recursive: true });
        for (const [name, text] of Object.entries(attributes)) {
            writeFileSync(join(root, directory, name), `${text}\n`);
        }
    };

async function failure(promise: Promise<unknown>): Promise<string> {
    try {
        await promise;
        return '';
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
}

/** The files of a directory made by a shell script; the script gets it as its working directory. */
function made(directory: string, script: string): (name: string) => Uint8Array {
    mkdirSync(directory, { recursive: true });
    const result = runProgram(['sh', '-ec', script], { cwd: directory, timeoutMs: 60_000 });
    if (!result.ok) throw new Error(result.stderr);
    return (name) => new Uint8Array(readFileSync(join(directory, name)));
}

const sha256Of = (bytes: Uint8Array): string => {
    const sum = new GLib.Checksum(GLib.ChecksumType.SHA256);
    sum.update(bytes);
    return sum.get_string();
};

const detection = async () => {
    await describe('the phones on the cable', async () => {
        await it('are read over fastboot', async () => {
            await onBench(async ({ phone, system }) => {
                phone.vars['slot-count'] = '2';
                const [one, ...rest] = await system().phones();
                expect(rest.length).toBe(0);
                expect(one?.port).toBe('1-2');
                expect(one?.match.kind).toBe('exact');
                expect(one?.facts).toStrictEqual({
                    link: 'fastboot',
                    serial: SERIAL,
                    names: ['fajita', 'Android'],
                    unlocked: true,
                    currentSlot: 'a',
                    slotCount: 2,
                    batteryOk: true,
                });
                phone.vars = { securestate: 'flashing_locked', 'is-userspace': 'yes' };
                const [locked] = await system().phones();
                expect([locked?.facts.unlocked, locked?.facts.link]).toStrictEqual([false, 'fastbootd']);
                phone.vars = { unlocked: 'maybe' };
                expect((await system().phones())[0]?.facts.unlocked).toBe(undefined);
                phone.vars = { 'denial-install': 'yes' };
                const [screen] = await system().phones();
                expect((screen?.facts as { installScreen?: string } | undefined)?.installScreen).toBe(
                    'denial',
                );
            });
        });

        await it('are read over adb, and say what a person has to do', async () => {
            await onBench(async ({ phone, system }) => {
                phone.plug('adb');
                const [one] = await system().phones();
                expect(one?.facts).toStrictEqual({
                    link: 'adb',
                    serial: SERIAL,
                    names: ['fajita', 'Android'],
                    model: 'ONEPLUS A6013',
                    unlocked: true,
                    currentSlot: 'b',
                    slotCount: 2,
                    androidVersion: 11,
                });
                phone.adbState = 'unauthorized';
                expect((await system().phones())[0]?.problem).toContain('allow USB debugging');
                phone.adbState = 'no permissions (user in plugdev group; are your udev rules wrong?)';
                expect((await system().phones())[0]?.problem).toContain('udev');
                phone.adbState = '';
                phone.plug('sideload');
                const [waiting] = await system().phones();
                expect([waiting?.facts.link, waiting?.match.kind]).toStrictEqual(['sideload', 'exact']);
                phone.plug('usb');
                expect((await system().phones())[0]?.problem).toContain('USB debugging is off');
            });
        });

        await it('are told apart by their maker in a recovery without a shell', async () => {
            const xiaomi: PhoneModel = {
                codename: 'apollon',
                vendor: 'Xiaomi',
                name: 'Mi 10T',
                aliases: ['apollo'],
            };
            const sony: PhoneModel = { codename: 'apollo', vendor: 'Sony', name: 'XZ2 Compact', aliases: [] };
            await onBench(async ({ phone, system }) => {
                phone.codename = 'apollo';
                const kind = async (maker: string): Promise<string> => {
                    phone.manufacturer = maker;
                    phone.plug('sideload');
                    const [seen] = await system({ models: [xiaomi, sony] }).phones();
                    return seen!.match.kind === 'exact' ? seen!.match.model.codename : seen!.match.kind;
                };
                expect(await kind('Xiaomi')).toBe('apollon');
                expect(await kind('Sony')).toBe('apollo');
                expect(await kind('Android')).toBe('ambiguous');
                // A bootloader has the name of Google on the bus, but Xiaomi's knows a variable of its own.
                phone.plug('fastboot');
                const inFastboot = async () =>
                    (await system({ models: [xiaomi, sony] }).phones())[0]!.match.kind;
                expect(await inFastboot()).toBe('ambiguous');
                phone.vars = { ...phone.vars, anti: '1' };
                expect(await inFastboot()).toBe('exact');
            });
        });
        await it('do not wait for one that is silent, nor ask it twice', async () => {
            await onBench(async ({ phone, seams, system }) => {
                const other = new FakePhone(phone.sysfs, '1-3');
                other.serial = 'OTHER0002';
                other.codename = 'enchilada';
                other.plug();
                phone.silent = true;
                let asked = 0;
                const run: SystemsSeams['run'] = async (argv, options) => {
                    if (argv[1] === 'devices') {
                        return answer(
                            phone.fastboot(['devices']).stdout + other.fastboot(['devices']).stdout,
                        );
                    }
                    if (argv[2] === other.serial) return other.fastboot(argv.slice(1));
                    if (argv[3] === 'getvar') asked += 1;
                    return seams.run!(argv, options);
                };
                const phones = await system({ run }).phones();
                expect(phones.map(({ match }) => match.kind)).toStrictEqual(['unknown', 'exact']);
                expect(phones[0]?.problem).toContain('does not answer');
                expect(asked).toBe(1);
            });
        });

        await it('are addressed by port when their serials are the same', async () => {
            await onBench(async ({ phone, seams, system }) => {
                new FakePhone(phone.sysfs, '1-3').plug();
                const targets = new Set<string>();
                const run: SystemsSeams['run'] = async (argv, options) => {
                    if (argv[1] === '-s') targets.add(argv[2] as string);
                    return seams.run!(argv, options);
                };
                await system({ run }).phones();
                expect([...targets].includes(SERIAL)).toBe(false);
                expect(targets.has('usb:1-2')).toBe(true);
                // A serial that is itself an address of another port.
                phone.serial = 'usb:1-3';
                phone.plug();
                targets.clear();
                await system({ run }).phones();
                expect([...targets].sort()).toStrictEqual([SERIAL, 'usb:1-2']);
            });
        });

        await it('are not asked while another run holds them', async () => {
            await onBench(async ({ phone, system }) => {
                const leaseHolder = (id: string) => (id === 'usb-1-2' ? 'session=1' : null);
                phone.silent = true;
                const [one] = await system({ leaseHolder }).phones();
                expect(one?.problem).toContain('session=1');
            });
        });

        await it('leave no adb server behind, and never end one that is not ours', async () => {
            await onBench(async ({ phone, system }) => {
                const adbServerRunning = async () => false;
                await system({ adbServerRunning }).phones();
                expect(phone.log).toStrictEqual([]);
                phone.plug('adb');
                await system().phones();
                expect(phone.log).toStrictEqual([]);
                await system({ adbServerRunning, anyLeaseHeld: () => true }).phones();
                expect(phone.log).toStrictEqual([]);
                await system({ adbServerRunning }).phones();
                expect(phone.log).toStrictEqual(['kill-server']);
            });
        });

        await it('in EDL are listed by their mode, without facts', async () => {
            await onBench(async ({ phone, system }) => {
                phone.unplug();
                const path = join(phone.sysfs, '1-4');
                mkdirSync(path);
                const files = {
                    idVendor: '05c6',
                    idProduct: '9008',
                    busnum: '1',
                    devnum: '9',
                    product: 'QUSB',
                };
                for (const [name, text] of Object.entries(files)) writeFileSync(join(path, name), text);
                const { phones } = await systemPhones(system());
                expect(phones[0]?.problem).toContain('EDL');
                expect([phones[0]?.link, phones[0]?.names]).toStrictEqual(['usb', []]);
            });
        });

        await it('keep their socket when a USB 3 port changes the bus', async () => {
            await onBench(async ({ phone }) => {
                const link = usb3Port(phone.sysfs);
                expect(peerPort('1-2', phone.sysfs)).toBe('2-2');
                rmSync(link);
                symlinkSync('../../2-1/2-1:1.0/2-1-port4', link);
                expect(peerPort('1-2', phone.sysfs)).toBe('2-1.4');
                expect(peerPort('1-9', phone.sysfs)).toBe(undefined);
                expect(listUsb(phone.sysfs).length).toBe(1);
            });
        });
    });

    await describe('the computer of the bench', async () => {
        const read = (...files: [string, Record<string, string>?][]) => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-class-'));
            try {
                for (const [directory, attributes] of files) classFiles(root)(directory, attributes);
                return readComputer(root);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        };
        const battery = { type: 'Battery', status: 'Discharging', capacity: '12' };

        await it('needs power only when it lives on a battery that is almost empty', async () => {
            expect(read().problem).toBe(undefined);
            expect(read(['power_supply/bat', battery]).problem).toContain('12 %');
            expect(read(['power_supply/bat', { ...battery, capacity: '20' }]).problem).toBe(undefined);
            expect(read(['power_supply/bat', { ...battery, status: 'Charging' }]).problem).toBe(undefined);
            expect(read(['power_supply/mouse', { ...battery, scope: 'Device' }]).problem).toBe(undefined);
            expect(read(['power_supply/bat', { type: 'Battery', status: 'Discharging' }]).problem).toBe(
                undefined,
            );
            const second = { ...battery, status: 'Not charging', capacity: '80' };
            expect(read(['power_supply/a', battery], ['power_supply/b', second]).problem).toBe(undefined);
        });

        await it('sees that it is the accessory on its USB-C cable', async () => {
            const accessory: [string, Record<string, string>] = [
                'typec/port0',
                { data_role: 'host [device]' },
            ];
            expect(read(accessory).cable).toBe(undefined);
            expect(typeof read(accessory, ['typec/port0-partner']).cable).toBe('string');
            expect(read(['typec/port0', { data_role: '[host] device' }], ['typec/port0-partner']).cable).toBe(
                undefined,
            );
        });

        await it('installs also where nothing can keep it awake', async () => {
            const hold = (): never => {
                throw new Error('no systemd-inhibit');
            };
            expect(await keepAwake({ hold }, 'x', async () => 7)).toBe(7);
        });
    });

    await it('reads the lines of adb devices', async () => {
        const text =
            '* daemon started successfully\nList of devices attached\n???????????? no permissions (missing udev rules? user is in the plugdev group); see [http://x] usb:1-4.2 transport_id:3\nABC offline usb:3-1\n';
        expect(parseAdbDevices(text)).toStrictEqual([
            { serial: '????????????', state: 'no permissions', port: '1-4.2' },
            { serial: 'ABC', state: 'offline', port: '3-1' },
        ]);
    });
};

const GPG_SCRIPT = `
export GNUPGHOME="$PWD/home"; mkdir -m 700 home
gpg --batch --quiet --passphrase '' --quick-gen-key 'Test <test@example.org>' ed25519 sign never
gpg --batch --armor --export > key.asc
gpg --batch --with-colons --list-keys | awk -F: '$1=="fpr"{print $10; exit}' > fpr
printf 'signed text\\n' > doc
gpg --batch --clearsign --output doc.asc doc
gpgconf --kill all
`;

const offers = async () => {
    await describe('the offers', async () => {
        await it('are cached for an hour, and a failed index is a problem entry', async () => {
            await onBench(async ({ site, system }) => {
                const broken = provider([flashBoot], FILES, {
                    info: { ...provider([]).info, id: 'nura', name: 'Nura' },
                    sources: () => [{ url: `${ORIGIN}/gone` }],
                });
                const backend = system({ providers: [provider([flashBoot]), broken] });
                const list = await backend.offers(fajita);
                expect(list.offers.map((offer) => offer.system.id)).toStrictEqual(['mobian']);
                expect(list.problems[0]?.system).toBe('nura');
                expect(list.problems[0]?.error).toContain('404');
                await backend.offers(fajita);
                expect(site.requests.filter((path) => path === '/index').length).toBe(1);
                // The missing one may be back.
                expect(site.requests.filter((path) => path === '/gone').length).toBe(2);
                await backend.offers(fajita, true);
                expect(site.requests.filter((path) => path === '/index').length).toBe(2);
            });
        });

        await it('take a missing optional index for "nothing here"', async () => {
            await onBench(async ({ system }) => {
                const seen: number[] = [];
                const quiet = provider([flashBoot], FILES, {
                    sources: () => [{ url: `${ORIGIN}/gone`, optional: true }],
                    releases: (_model, bodies) => {
                        seen.push(bodies.size);
                        return [];
                    },
                });
                const list = await system({ providers: [quiet] }).offers(fajita);
                expect([list.problems.length, list.offers[0]?.support, seen[0]]).toStrictEqual([
                    0,
                    'guided',
                    0,
                ]);
            });
        });

        await it('never follow a redirect to http', async () => {
            await onBench(async ({ site, system }) => {
                site.files.set('/index', (message) => {
                    message.get_response_headers().append('Location', 'http://example.org/other');
                    message.set_status(302, null);
                });
                const list = await system({ providers: [provider([flashBoot])] }).offers(fajita);
                expect(list.problems[0]?.error).toContain('not https');
            });
        });

        await it('show the evidence in words', async () => {
            await onBench(async ({ system }) => {
                const backend = system({ providers: [provider([flashBoot])] });
                const record = await systemOffers(backend, [fajita], { codename: 'OnePlus 6T' });
                expect(record.offers[0]?.evidence.name).toBe('Not tested yet');
                expect(record.offers[0]?.evidence.hint).toContain('nobody has reported');
                expect(await failure(systemOffers(backend, [fajita], { codename: 'x' }))).toContain('x');
            });
        });
    });

    await describe('a signed index', async () => {
        await it('reaches the provider only with the pinned key, and only its signed part', async () => {
            await onBench(async ({ root, site, system }) => {
                const file = made(join(root, 'gpg'), GPG_SCRIPT);
                const text = (name: string) => new TextDecoder().decode(file(name));
                const key: PinnedKeyData = {
                    kind: 'pgp',
                    identity: text('fpr').trim(),
                    key: text('key.asc'),
                    source: ORIGIN,
                };
                let seen = '';
                const signed = provider([flashBoot], FILES, {
                    sources: () => [{ url: `${ORIGIN}/index`, clearsigned: 'test' }],
                    releases: (_model, bodies) => {
                        seen = bodies.get(`${ORIGIN}/index`) ?? '';
                        return [];
                    },
                });
                const ask = async (document: string, pinned: PinnedKeyData) => {
                    seen = '';
                    site.files.set('/index', document);
                    const backend = system({ providers: [signed], keys: { test: pinned } });
                    return (await backend.offers(fajita, true)).problems.length;
                };
                expect(await ask(`before\n${text('doc.asc')}after\n`, key)).toBe(0);
                expect(seen).toBe('signed text\n');
                expect(await ask(text('doc.asc').replace('signed text', 'other text'), key)).toBe(1);
                expect(await ask('no signature', key)).toBe(1);
                // A second block, unsigned by the pinned key, must not ride along.
                const block = text('doc.asc');
                const forged = block.replace('signed text', 'forged text');
                expect(await ask(`${block}\n${forged}`, key)).toBe(1);
                expect(await ask(`${block}\n${block}`, key)).toBe(1);
                expect(await ask(text('doc.asc'), { ...key, identity: 'A'.repeat(40) })).toBe(1);
                expect(seen).toBe('');
            });
        });
    });
};

const downloads = async () => {
    await describe('the files of an install', async () => {
        await it('are refused with a wrong checksum before any write', async () => {
            await onBench(async ({ phone, site, root, plan, install }) => {
                site.files.set('/userdata.img', `${USERDATA}x`);
                expect(await failure(install(plan([flashBoot, flashData])))).toContain('checksum');
                expect(phone.log).toStrictEqual([]);
                expect(readdirSync(join(root, 'cache', 'work'))).toStrictEqual([]);
                expect(existsSync(join(root, 'records'))).toBe(false);
            });
        });

        await it('go on where a transfer stopped, and are used again by their hash', async () => {
            await onBench(async ({ site, plan, install }) => {
                let broken = true;
                const good = new TextEncoder().encode(USERDATA);
                site.files.set('/userdata.img', (message) => {
                    message.set_status(200, null);
                    const body = message.get_response_body();
                    if (broken) {
                        broken = false;
                        // Promises more than it sends: a connection that broke.
                        message.get_response_headers().set_encoding(Soup.Encoding.CONTENT_LENGTH);
                        message.get_response_headers().set_content_length(good.length);
                        body.append(good.slice(0, 700_000));
                        body.complete();
                        message.connect('wrote-chunk', () => message.get_socket()?.shutdown(true, true));
                        return;
                    }
                    body.append(good);
                });
                expect((await install(plan([flashData]))).record.result).toBe('done');
                const asked = site.requests.filter((path) => path.startsWith('/userdata'));
                expect(asked.length).toBe(2);
                expect(/^\/userdata\.img bytes=\d+-$/.test(asked[1] ?? '')).toBe(true);
                site.requests.length = 0;
                expect((await install(plan([flashData]))).record.result).toBe('done');
                expect(site.requests).toStrictEqual([]);
            });
        });

        await it('start over when the resumed part does not fit', async () => {
            await onBench(async ({ root, site, plan, install }) => {
                const parts = join(root, 'cache', 'parts');
                mkdirSync(parts, { recursive: true });
                const [boot] = FILES;
                const hash = sha256Text(BOOT);
                writeFileSync(join(parts, sha256Text(`${boot?.url}\n${hash}`)), 'junk');
                expect((await install(plan([flashBoot], [boot!]))).record.result).toBe('done');
                expect(site.requests).toStrictEqual(['/boot.img bytes=4-', '/boot.img']);
            });
        });

        await it('never share a half-written file with another run', async () => {
            await onBench(async ({ root, plan, install }) => {
                const parts = join(root, 'cache', 'parts');
                mkdirSync(parts, { recursive: true });
                const [boot] = FILES;
                const key = sha256Text(`${boot?.url}\n${sha256Text(BOOT)}`);
                // Process 1 always runs: its part is in use.
                const foreign = join(parts, `${key}.1.other-run`);
                writeFileSync(foreign, 'half');
                expect((await install(plan([flashBoot], [boot!]))).record.result).toBe('done');
                expect(readFileSync(foreign, 'utf8')).toBe('half');
                expect(readdirSync(parts).length).toBe(1);
            });
        });

        await it('need enough free disk space', async () => {
            await onBench(async ({ phone, site, plan, install }) => {
                const text = await failure(install(plan([flashData]), {}, { freeBytes: () => 1000 }));
                expect(text).toContain('disk space');
                expect([phone.log.length, site.requests.length]).toStrictEqual([0, 0]);
            });
        });

        await it('keep the cache below its limit', async () => {
            await onBench(async ({ root, plan, install }) => {
                await install(plan([flashData], [FILES[1]!]));
                await install(plan([flashBoot], [FILES[0]!]), {}, { cacheLimitBytes: 1000 });
                expect(readdirSync(join(root, 'cache', 'files'))).toStrictEqual([sha256Text(BOOT)]);
            });
        });

        await it('are unpacked from xz, zstd, zip, tar.xz and tar.gz', async () => {
            await onBench(async ({ root, phone, seams, site, plan, install }) => {
                const file = made(
                    join(root, 'pack'),
                    `mkdir d; printf 'packed image' > d/i.img; printf other > other
                     xz -k -c d/i.img > a.xz; zstd -q -c d/i.img > a.zst; tar cJf a.tar.xz d other; tar czf a.tgz d other
                     python3 -I -c "import zipfile as z
a=z.ZipFile('a.zip','w',z.ZIP_DEFLATED); a.write('d/i.img'); a.writestr('../evil','evil')
a.write('other','other',z.ZIP_STORED); a.close()"`,
                );
                const packed = (name: string, unpack: ImageFile['unpack']): ImageFile => {
                    site.files.set(`/${name}`, file(name));
                    const check: Check = { kind: 'sha256', sha256: sha256Of(file(name)) };
                    return { role: 'boot', name, url: `${ORIGIN}/${name}`, check, unpack };
                };
                const flashed: string[] = [];
                const run: SystemsSeams['run'] = async (argv, options) => {
                    if (argv.includes('flash')) flashed.push(readFileSync(argv.at(-1) as string, 'utf8'));
                    return seams.run!(argv, options);
                };
                const good = [
                    packed('a.xz', { kind: 'xz' }),
                    packed('a.zst', { kind: 'zstd' }),
                    packed('a.zip', { kind: 'zip', member: 'd/i.img' }),
                    packed('a.zip', { kind: 'zip', member: 'other' }),
                    packed('a.tar.xz', { kind: 'tar.xz', member: 'd/i.img' }),
                    packed('a.tgz', { kind: 'tar.gz', member: 'd/i.img', bytes: 12 }),
                ];
                for (const one of good) await install(plan([flashBoot], [one]), {}, { run });
                const text = 'packed image';
                expect(flashed).toStrictEqual([text, text, text, 'other', text, text]);

                phone.log.length = 0;
                for (const member of ['nope', 'd']) {
                    const missing = packed('a.tar.xz', { kind: 'tar.xz', member });
                    expect(await failure(install(plan([flashBoot], [missing])))).toContain('unpacked');
                }
                const short = packed('a.tgz', { kind: 'tar.gz', member: 'd/i.img', bytes: 13 });
                expect(await failure(install(plan([flashBoot], [short])))).toContain('damaged');
                // The plan refuses it; a plan that got past that is refused here.
                const fine = plan([flashBoot], [packed('a.zip', { kind: 'zip', member: 'other' })]);
                const evil = packed('a.zip', { kind: 'zip', member: '../evil' });
                const forged = { ...fine, release: { ...fine.release, files: [evil] } };
                expect(await failure(install(forged))).toContain('not a plain file name');
                expect(phone.log).toStrictEqual([]);
                expect(existsSync(join(root, 'cache', 'work', 'evil'))).toBe(false);
            });
        });

        await it('of one tar.gz are unpacked in one pass, and only plain files', async () => {
            await onBench(async ({ root, phone, seams, site, plan, install }) => {
                const file = made(
                    join(root, 'pack'),
                    `mkdir d; printf one > d/boot.img; printf second > d/data.img; ln -s /etc/hostname d/link.img
                     tar czf a.tgz d`,
                );
                site.files.set('/a.tgz', file('a.tgz'));
                const check: Check = { kind: 'sha256', sha256: sha256Of(file('a.tgz')) };
                const member = (role: string, name: string, bytes: number): ImageFile => ({
                    role,
                    name: 'a.tgz',
                    url: `${ORIGIN}/a.tgz`,
                    check,
                    unpack: { kind: 'tar.gz', member: `d/${name}.img`, bytes },
                });
                const flashed: string[] = [];
                let passes = 0;
                const run: SystemsSeams['run'] = async (argv, options) => {
                    if (argv[0] === 'tar') passes += 1;
                    if (argv.includes('flash')) flashed.push(readFileSync(argv.at(-1) as string, 'utf8'));
                    return seams.run!(argv, options);
                };
                const both = [member('boot', 'boot', 3), member('userdata', 'data', 6)];
                await install(plan([flashBoot, flashData], both), {}, { run });
                expect([flashed, passes]).toStrictEqual([['one', 'second'], 1]);
                expect(readdirSync(join(root, 'cache', 'work'))).toStrictEqual([]);

                phone.log.length = 0;
                for (const [name, bytes, words] of [
                    ['link', 13, 'damaged'],
                    ['boot', 4, 'damaged'],
                    ['nope', 1, 'unpacked'],
                ] as const) {
                    const text = await failure(install(plan([flashBoot], [member('boot', name, bytes)])));
                    expect(text).toContain(words);
                    expect(text.includes(root)).toBe(false);
                }
                expect(phone.log).toStrictEqual([]);
            });
        });

        await it('are not unpacked onto a disk they would fill', async () => {
            await onBench(async ({ root, site, seams, plan, install }) => {
                const file = made(
                    join(root, 'pack'),
                    `head -c 5000000 /dev/zero > i.img; xz -k -c i.img > a.xz; zstd -q i.img -o a.zst
                     tar cJf a.tar.xz i.img; tar czf a.tgz i.img`,
                );
                // Enough for the small files, not for what is in them.
                const freeBytes = () => SPARE_BYTES + 1_000_000;
                const kinds: [string, ImageFile['unpack']][] = [
                    ['a.xz', { kind: 'xz' }],
                    ['a.zst', { kind: 'zstd' }],
                    ['a.tar.xz', { kind: 'tar.xz', member: 'i.img' }],
                    ['a.tgz', { kind: 'tar.gz', member: 'i.img', bytes: 5_000_000 }],
                ];
                for (const [name, unpack] of kinds) {
                    site.files.set(`/${name}`, file(name));
                    const check: Check = { kind: 'sha256', sha256: sha256Of(file(name)) };
                    const packed = { role: 'boot', name, url: `${ORIGIN}/${name}`, check, unpack };
                    const run = install(plan([flashBoot], [packed]), {}, { ...seams, freeBytes });
                    expect(await failure(run)).toContain('free disk space');
                }
            });
        });

        await it('name no path of this computer when they cannot be unpacked', async () => {
            await onBench(async ({ root, site, plan, install }) => {
                site.files.set('/a.xz', 'not xz');
                const check: Check = { kind: 'sha256', sha256: sha256Text('not xz') };
                const broken: ImageFile = {
                    role: 'boot',
                    name: 'a.xz',
                    url: `${ORIGIN}/a.xz`,
                    check,
                    unpack: { kind: 'xz' },
                };
                const text = await failure(install(plan([flashBoot], [broken])));
                expect(text).toContain('a.xz');
                expect(text.includes(root)).toBe(false);
            });
        });

        await it('are checked against signatures of pinned keys', async () => {
            await onBench(async ({ root, phone, site, plan, install }) => {
                const file = made(
                    join(root, 'keys'),
                    `printf 'signed text\\n' > doc; ssh-keygen -q -t ed25519 -N '' -C '' -f ssh
                     ssh-keygen -q -Y sign -f ssh -n file < doc > doc.ssh
                     sha256sum doc > SUMS; ssh-keygen -q -Y sign -f ssh -n file < SUMS > SUMS.ssh`,
                );
                for (const name of ['doc', 'doc.ssh', 'SUMS', 'SUMS.ssh'])
                    site.files.set(`/${name}`, file(name));
                const keys = {
                    ssh: {
                        kind: 'ssh' as const,
                        identity: 'release@example.org',
                        key: new TextDecoder().decode(file('ssh.pub')),
                        source: ORIGIN,
                    },
                };
                const signature = (url: string, namespace = 'file') =>
                    ({ kind: 'ssh', url: `${ORIGIN}/${url}`, key: 'ssh', namespace }) as const;
                const doc = (check: Check): ImageFile => ({
                    role: 'boot',
                    name: 'doc',
                    url: `${ORIGIN}/doc`,
                    check,
                });
                const good: Check[] = [
                    { kind: 'signature', signature: signature('doc.ssh') },
                    { kind: 'sha256-file', url: `${ORIGIN}/SUMS`, signature: signature('SUMS.ssh') },
                ];
                for (const check of good) {
                    const { record } = await install(plan([flashBoot], [doc(check)]), {}, { keys });
                    expect(record.result).toBe('done');
                }
                phone.log.length = 0;
                const bad: Check[] = [
                    { kind: 'signature', signature: signature('SUMS.ssh') },
                    { kind: 'signature', signature: signature('doc.ssh', 'other') },
                    { kind: 'sha256-file', url: `${ORIGIN}/SUMS`, signature: signature('doc.ssh') },
                ];
                for (const check of bad) {
                    const text = await failure(install(plan([flashBoot], [doc(check)]), {}, { keys }));
                    expect(text).toContain('does not fit the pinned key');
                }
                expect(phone.log).toStrictEqual([]);
            });
        });
    });

    await it('reads the usual checksum files, and no unclear one', async () => {
        const [a, b] = ['a'.repeat(64), 'b'.repeat(64)];
        expect(checksumFor(`${b}  other.img\n${a} *./boot.img\n`, ['boot.img'])).toBe(a);
        expect(checksumFor(`SHA256 (boot.img) = ${a}\n`, ['boot.img'])).toBe(a);
        expect(checksumFor(`${a}\n`, ['boot.img'])).toBe(a);
        expect(checksumFor(`${a}  boot.img\n${b}  boot.img\n`, ['boot.img'])).toBe(undefined);
        expect(checksumFor(`${b}  other.img\n`, ['boot.img'])).toBe(undefined);
    });
};

const installs = async () => {
    await describe('an install', async () => {
        await it('runs its steps on the leased phone and leaves a record', async () => {
            await onBench(async ({ phone, leases, events, plan, install, system }) => {
                const { record, id } = await install(
                    plan([
                        { kind: 'erase', partition: 'dtbo' },
                        flashBoot,
                        toBootloader,
                        flashData,
                        toSystem,
                    ]),
                );
                expect(phone.log).toStrictEqual([
                    'erase dtbo',
                    '--slot=all flash boot 0-boot.img',
                    'reboot bootloader',
                    'flash userdata 1-userdata.img',
                    'reboot',
                ]);
                expect(record.result).toBe('done');
                expect(record.tools.fastboot).toBe('37.0.3-1');
                expect(leases).toStrictEqual(['fajita', 'usb-1-2']);
                const order = events.map(({ kind }) => kind);
                expect(order.indexOf('ready') < order.indexOf('step')).toBe(true);
                expect(order.lastIndexOf('download') < order.indexOf('ready')).toBe(true);
                expect(system().records()[0]?.id).toBe(id);
            });
        });

        await it('needs its own confirmation', async () => {
            await onBench(async ({ phone, site, plan, install }) => {
                expect(await failure(install(plan([flashBoot]), { confirm: 'yes' }))).toContain('INSTALL');
                expect([phone.log.length, site.requests.length]).toStrictEqual([0, 0]);
            });
        });

        await it('refuses a locked phone, an unknown lock state and a low battery', async () => {
            await onBench(async ({ phone, site, plan, install }) => {
                const cases: [Record<string, string>, string][] = [
                    [{ unlocked: 'no' }, 'locked'],
                    [{}, 'does not say'],
                    [{ unlocked: 'yes', 'battery-soc-ok': 'no' }, 'battery'],
                ];
                for (const [vars, words] of cases) {
                    phone.vars = vars;
                    expect(await failure(install(plan([flashBoot])))).toContain(words);
                }
                phone.codename = 'enchilada';
                expect(await failure(install(plan([flashBoot])))).toContain('not a OnePlus 6T');
                expect([phone.log.length, site.requests.length]).toStrictEqual([0, 0]);
            });
        });

        await it('does not start on a computer with a low battery, and keeps it awake else', async () => {
            await onBench(async ({ root, phone, site, plan, install }) => {
                const battery = classFiles(join(root, 'class'));
                battery('power_supply/bat', { type: 'Battery', status: 'Discharging', capacity: '9' });
                const held: string[] = [];
                const hold: SystemsSeams['hold'] = (argv) => {
                    held.push(argv[0] ?? '');
                    return { firstLine: 'held', release: () => void held.push('released') };
                };
                expect(await failure(install(plan([flashBoot]), {}, { hold }))).toContain('at 9 %');
                expect([phone.log.length, site.requests.length, held.length]).toStrictEqual([0, 0, 0]);
                battery('power_supply/bat', { status: 'Charging' });
                await install(plan([flashBoot]), {}, { hold });
                expect(held).toStrictEqual(['systemd-inhibit', 'released']);
            });
        });

        await it('refuses a phone whose Android calls it locked before it downloads or restarts', async () => {
            await onBench(async ({ phone, site, plan, install, system }) => {
                phone.plug('adb');
                phone.androidLock = '1';
                expect(await failure(install(plan([toBootloader, flashBoot])))).toContain('locked');
                expect([phone.log.length, site.requests.length]).toStrictEqual([0, 0]);
                const backend = system({ providers: [provider([flashBoot])] });
                expect((await choosePlan(backend, { system: 'mobian' })).blocked).toContain('locked');
                phone.androidLock = '0';
                expect((await choosePlan(backend, { system: 'mobian' })).blocked).toBe(undefined);
            });
        });

        await it('refuses a locked phone that showed it only in the bootloader', async () => {
            await onBench(async ({ phone, root, plan, install }) => {
                phone.plug('adb');
                phone.vars.unlocked = 'no';
                expect(await failure(install(plan([toBootloader, flashBoot])))).toContain('locked');
                expect(phone.log).toStrictEqual(['reboot bootloader']);
                expect(existsSync(join(root, 'records'))).toBe(false);
            });
        });

        await it('stops before the next write when another phone comes back', async () => {
            for (const swap of [{ codename: 'enchilada' }, { serial: 'OTHER0002' }]) {
                await onBench(async ({ phone, plan, install }) => {
                    phone.onReboot = () => {
                        // The old one is unplugged under its own name first.
                        phone.unplug();
                        Object.assign(phone, swap);
                        return 'fastboot';
                    };
                    const { record } = await install(plan([flashBoot, toBootloader, flashData]));
                    expect(phone.log).toStrictEqual([
                        '--slot=all flash boot 0-boot.img',
                        'reboot bootloader',
                    ]);
                    expect(record.result).toBe('failed');
                    expect(record.steps.at(-1)?.result === 'done').toBe(false);
                    expect(record.error?.includes('nothing was written')).toBe(false);
                });
            }
        });

        await it('refuses a phone of the same model that was swapped in during the download', async () => {
            await onBench(async ({ phone, plan, install }) => {
                const onEvent = (event: InstallEvent): void => {
                    if (event.kind === 'ready') {
                        phone.unplug();
                        phone.serial = 'OTHER0002';
                        phone.plug();
                    }
                };
                const text = await failure(install(plan([flashBoot]), { onEvent }));
                expect(text).toContain('another phone');
                expect(phone.log).toStrictEqual([]);
            });
        });

        await it('refuses a phone of the same model that was swapped in during the restart', async () => {
            await onBench(async ({ phone, install }) => {
                phone.plug('adb');
                phone.onReboot = () => {
                    phone.unplug();
                    phone.serial = 'OTHER0002';
                    return 'fastboot';
                };
                expect(await failure(install(fromAndroid()))).toContain('may be another phone');
                expect(phone.log).toStrictEqual(['reboot bootloader']);
            });
        });

        await it('refuses a phone that changed its slot since the plan was made', async () => {
            await onBench(async ({ phone, install }) => {
                phone.plug('adb');
                const text = await failure(install({ ...fromAndroid(), slot: 'b' }));
                expect(text).toContain('slot a now');
                expect(phone.log).toStrictEqual(['reboot bootloader']);
            });
        });

        await it('sees a run that holds the other name of a USB 3 port', async () => {
            await onBench(async ({ phone, root, plan, install, system }) => {
                usb3Port(join(root, 'sysfs'));
                const leaseHolder = (id: string) => (id === 'usb-2-2' ? 'session=1' : null);
                expect(await failure(install(plan([flashBoot]), {}, { leaseHolder }))).toContain('session=1');
                expect((await system({ leaseHolder }).phones())[0]?.problem).toContain('session=1');
                expect(phone.log).toStrictEqual([]);
            });
        });

        await it('takes a phone that names only its chip over the restart it does itself', async () => {
            await onBench(async ({ phone, plan, install, system }) => {
                const begin = (): InstallPlan => {
                    phone.codename = 'fajita';
                    phone.plug('adb');
                    return fromAndroid();
                };
                phone.onReboot = () => {
                    phone.codename = 'sdm845';
                    return 'fastboot';
                };
                const { record } = await install(begin());
                expect(record.result).toBe('done');
                expect(phone.log).toStrictEqual([
                    'reboot bootloader',
                    '--slot=all flash boot 0-boot.img',
                    'flash userdata 1-userdata.img',
                ]);

                // The same phone, but the person starts from the bootloader.
                phone.log.length = 0;
                const blocked = await failure(install(plan([flashBoot])));
                expect(blocked).toContain('allow USB debugging');
                const { phones } = await systemPhones(system());
                expect(phones[0]?.problem).toContain('by itself');

                // Another serial after the restart.
                phone.onReboot = () => {
                    phone.unplug();
                    phone.codename = 'sdm845';
                    phone.serial = 'OTHER0002';
                    return 'fastboot';
                };
                const text = await failure(install(begin()));
                expect(text).toContain('does not prove');
                expect(phone.log).toStrictEqual(['reboot bootloader']);
            });
        });

        await it('refuses a plan for the bootloader when the phone runs Android', async () => {
            await onBench(async ({ phone, site, plan, install }) => {
                phone.plug('adb');
                expect(await failure(install(plan([flashBoot])))).toContain('make the plan again');
                expect([phone.log.length, site.requests.length]).toStrictEqual([0, 0]);
            });
        });

        await describe('with an install screen', async () => {
            const until: InstallStep = { kind: 'person', text: () => 'Wait', until: 'installScreen' };
            const screenPlan = (steps: readonly InstallStep[]) => {
                const release: Release = { ...releaseOf(FILES), system: 'denial' };
                const own = provider([], FILES, { info: { ...provider([]).info, id: 'denial' } });
                return planInstall({ ...own, steps: () => steps }, fajita, release, {
                    link: 'fastboot',
                    names: ['fajita'],
                });
            };
            const showScreen = (phone: FakePhone) => {
                phone.unplug();
                phone.serial = '6.18.2-denial';
                phone.codename = 'OnePlus Technology 6T';
                phone.vars = { 'denial-install': 'yes', 'current-slot': 'a' };
            };

            await it('does not take the screen for the bootloader', async () => {
                await onBench(async ({ phone, install }) => {
                    phone.vars = { 'denial-install': 'yes', 'current-slot': 'a' };
                    expect(await failure(install(screenPlan([flashBoot])))).toContain('instead of its boot');
                    expect(phone.log).toStrictEqual([]);
                });
            });
            await it('goes on in the screen that its own images started', async () => {
                await onBench(async ({ phone, install }) => {
                    let screens = 0;
                    phone.onReboot = () => {
                        screens += 1;
                        if (screens > 1) return undefined;
                        showScreen(phone);
                        return 'fastboot';
                    };
                    const steps = [flashBoot, toSystem, until, flashData, toSystem];
                    const { record, secrets } = await install(screenPlan(steps));
                    expect(record.error).toBe(undefined);
                    expect(phone.log.at(-2)).toBe('flash userdata 1-userdata.img');
                    expect(secrets).toStrictEqual([SERIAL]);
                });
            });

            await it('writes nothing more when the phone is in its bootloader instead', async () => {
                await onBench(async ({ phone, install }) => {
                    const { record } = await install(screenPlan([flashBoot, until, flashData]));
                    expect(record.failedStep).toBe(2);
                    expect(record.error).toContain('install screen');
                    expect(phone.log.some((line) => line.includes('userdata'))).toBe(false);
                });
            });

            await it('stops when the phone leaves the screen before the write', async () => {
                await onBench(async ({ phone, install }) => {
                    const { vars, serial, codename } = phone;
                    phone.onReboot = () => {
                        showScreen(phone);
                        return 'fastboot';
                    };
                    const leave: InstallStep = { kind: 'person', text: () => 'Leave' };
                    const personDone = () => {
                        phone.unplug();
                        Object.assign(phone, { vars, serial, codename });
                        phone.plug('fastboot');
                        return Promise.resolve();
                    };
                    const steps = [flashBoot, toSystem, until, leave, flashData];
                    const { record } = await install(screenPlan(steps), { personDone });
                    expect(record.failedStep).toBe(5);
                    expect(record.error).toContain('not in the install screen');
                    expect(phone.log.some((line) => line.includes('userdata'))).toBe(false);
                });
            });
        });

        await it('fails when the phone does not come back', async () => {
            await onBench(async ({ phone, plan, install }) => {
                phone.onReboot = () => undefined;
                const { record } = await install(plan([flashBoot, toBootloader, flashData]));
                expect(record.failedStep).toBe(2);
                expect(record.error).toContain('did not come back');
                expect(record.steps.map(({ result }) => result)).toStrictEqual(['done', 'failed', 'skipped']);
            });
        });

        await it('sees a phone that falls back into its bootloader', async () => {
            await onBench(async ({ phone, plan, install }) => {
                phone.onReboot = () => 'fastboot';
                const { record } = await install(plan([flashBoot, toSystem]));
                expect(record.error).toContain('instead of the system');
            });
        });

        await it('writes nothing when it is cancelled before the first write, and goes on after it', async () => {
            await onBench(async ({ phone, root, events, plan, install }) => {
                const steps = plan([toBootloader, flashBoot, flashData]);
                const at = (kind: InstallEvent['kind'], index?: number) => () =>
                    events.some(
                        (event) => event.kind === kind && (event as { index?: number }).index === index,
                    );
                for (const cancelled of [at('download'), at('ready'), at('step', 0), at('step', 1)]) {
                    events.length = 0;
                    expect(await failure(install(steps, { cancelled }))).toContain('cancelled');
                }
                expect(phone.log.some((line) => line.includes('flash'))).toBe(false);
                expect(existsSync(join(root, 'records'))).toBe(false);
                events.length = 0;
                phone.plug('fastboot');
                const { record } = await install(steps, { cancelled: at('step-done', 1) });
                expect(record.result).toBe('done');
            });
        });

        await it('puts no serial into its record or report', async () => {
            await onBench(async ({ phone, seams, plan, install, system }) => {
                const run: SystemsSeams['run'] = async (argv, options) =>
                    argv.includes('flash')
                        ? answer('', `FAILED on ${SERIAL} (remote: 'no') /home/anna/x`, 1)
                        : seams.run!(argv, options);
                const stored = await install(plan([flashBoot]), {}, { run });
                expect(JSON.stringify(stored.record).includes(SERIAL)).toBe(false);
                expect(stored.record.error).toContain("remote: 'no'");
                const report = systemReport(system(), {
                    outcome: 'failed',
                    comment: `my ${SERIAL}`,
                    works: ['touch'],
                });
                expect(`${report.text}${decodeURIComponent(report.url)}`.includes(SERIAL)).toBe(false);
                expect(report.text.includes('anna')).toBe(false);
                expect(report.text).toContain('| touch | yes |');
                expect(() => systemReport(system(), { outcome: 'great' })).toThrow();
                expect(() => systemReport(system(), { outcome: 'failed', works: ['x'] })).toThrow();
                expect(phone.log.length).toBe(0);
            });
        });
    });

    await describe('a step for a person', async () => {
        const toRecovery: InstallStep = {
            kind: 'person',
            text: () => 'Open the recovery',
            until: 'recovery',
        };
        const read: InstallStep = { kind: 'person', text: () => 'Read the screen' };

        await it('ends when the phone shows up, or when the person says so', async () => {
            await onBench(async ({ phone, events, plan, install }) => {
                const done: number[] = [];
                const { record } = await install(plan([toRecovery, read]), {
                    onEvent: (event) => {
                        if (event.kind === 'person' && event.waits) phone.plug('recovery');
                        events.push(event);
                    },
                    personDone: async (index) => void done.push(index),
                });
                expect([record.result, done]).toStrictEqual(['done', [1]]);
                const waits = events.flatMap((event) => (event.kind === 'person' ? [event.waits] : []));
                expect(waits).toStrictEqual([true, false]);
            });
        });

        await it('can say that a step did not work: nothing is recorded before the first write', async () => {
            await onBench(async ({ root, phone, plan, install }) => {
                const personDone = async () => {
                    throw new Error('the screen says something else');
                };
                expect(await failure(install(plan([read, flashBoot]), { personDone }))).toContain('else');
                expect([phone.log.length, existsSync(join(root, 'records'))]).toStrictEqual([0, false]);
                const { record } = await install(plan([flashBoot, read]), { personDone });
                expect([record.result, record.failedStep]).toStrictEqual(['failed', 2]);
                expect(record.error).toContain('else');
            });
        });

        await it('is refused before the download when nobody can answer', async () => {
            await onBench(async ({ site, plan, install }) => {
                expect(await failure(install(plan([flashBoot, read])))).toContain('person');
                expect(site.requests.length).toBe(0);
            });
        });

        await it('has a limit, and a cancel ends it', async () => {
            await onBench(async ({ seams, plan, install }) => {
                const { now, sleep } = seams.clock!;
                const clock = { now, sleep: (ms: number) => sleep(ms * 60) };
                const { record } = await install(plan([toRecovery]), {}, { clock });
                expect(record.error).toContain('did not show up');
                let polls = 0;
                const cancelled = () => (polls += 1) > 20;
                const never = () => new Promise<void>(() => undefined);
                expect(await failure(install(plan([read]), { cancelled, personDone: never }))).toContain(
                    'cancelled',
                );
            });
        });
    });

    await describe('a sideload', async () => {
        const send: InstallStep = { kind: 'sideload', file: 'boot' };
        const LOST = answer('serving: 47%', 'adb: failed to read command: Success', 1);
        const ended = (status: number) => `Install from ADB completed with status ${status}.\n`;

        await it('is done only when that can be seen', async () => {
            const cases: [ProgramResult, string, 'done' | 'failed'][] = [
                [answer('Total xfer: 1.00x'), '', 'done'],
                [answer('Total xfer: 1.00x'), ended(1), 'failed'],
                [LOST, '', 'failed'],
                [LOST, ended(0), 'done'],
                [LOST, ended(1), 'failed'],
                [answer('', 'adb: sideload connection failed: closed', 1), ended(0), 'failed'],
            ];
            for (const [result, log, wanted] of cases) {
                await onBench(async ({ phone, plan, install }) => {
                    phone.plug('sideload');
                    phone.sideload = result;
                    phone.recoveryLog = log;
                    const { record } = await install(plan([send]));
                    expect(record.result).toBe(wanted);
                    if (result === LOST && log === '') expect(record.error).toContain('cannot see');
                });
            }
        });

        await it('without a hand on the phone ends in the system, not in the recovery', async () => {
            const steps: InstallStep[] = [
                flashBoot,
                { kind: 'erase', partition: 'metadata' },
                { kind: 'reboot', to: 'sideload' },
                { ...send, restarts: true },
            ];
            const cases: [ProgramResult, Link | undefined, string][] = [
                [answer('Total xfer: 1.00x'), 'usb', ''],
                [LOST, 'usb', ''],
                // A new system without a USB mode is not on the bus.
                [LOST, undefined, ''],
                [LOST, 'fastboot', 'bootloader instead'],
                [LOST, 'recovery', 'still in its recovery'],
                [LOST, 'sideload', 'still in its recovery'],
                [answer('', 'adb: sideload connection failed: closed', 1), 'usb', 'closed'],
            ];
            for (const [result, after, problem] of cases) {
                await onBench(async ({ phone, plan, install }) => {
                    phone.onReboot = () => 'sideload';
                    phone.sideload = result;
                    phone.afterSideload = () => (after === undefined ? phone.unplug() : phone.plug(after));
                    const { record } = await install(plan(steps));
                    expect(phone.log.slice(1)).toStrictEqual([
                        'erase metadata',
                        'flash misc order.img',
                        'reboot',
                        'sideload 0-boot.img',
                    ]);
                    expect(record.result).toBe(problem === '' ? 'done' : 'failed');
                    if (problem !== '') expect(record.error).toContain(problem);
                });
            }
        });

        await it('does not take the result of an earlier file for its own', async () => {
            await onBench(async ({ phone, plan, install }) => {
                phone.plug('sideload');
                phone.sideload = LOST;
                phone.recoveryLog = ended(0);
                const again: InstallStep = { kind: 'person', text: () => 'Again', until: 'sideload' };
                const { record } = await install(plan([send, again, send]), {
                    onEvent: (event) => {
                        if (event.kind === 'person') phone.plug('sideload');
                    },
                });
                expect(record.failedStep).toBe(3);
            });
        });
    });

    await describe('an install job', async () => {
        await it('needs the confirm text, waits for the person and ends with the record', async () => {
            await onBench(async ({ root, phone, seams, system }) => {
                const read: InstallStep = { kind: 'person', text: () => 'Read the screen' };
                const backend = system({ providers: [provider([flashBoot, read])] });
                const jobs = join(root, 'jobs');
                const start = (more: object) =>
                    startSystemInstall(backend, { system: 'mobian', ...more }, jobs, () => 1);
                const plan = (await start({ dry_run: true })) as PlanRecord;
                expect(plan.warnings.length > 0 && plan.confirm.startsWith('INSTALL mobian ON fajita')).toBe(
                    true,
                );
                expect(await failure(start({}))).toContain('INSTALL');
                expect(existsSync(jobs)).toBe(false);
                const { job } = (await start({ confirm: plan.confirm })) as { job: string };
                const log: string[] = [];
                const clock = {
                    now: seams.clock!.now,
                    sleep: async () => {
                        expect(() => continueSystemJob(job, 1, jobs)).toThrow();
                        continueSystemJob(job, 2, jobs);
                    },
                };
                const directory = join(jobs, job);
                const status = await finishJob(directory, (spec: JobSpec) =>
                    systemWorker(spec, directory, backend, (line) => void log.push(line), clock),
                );
                expect(status.state).toBe('done');
                expect(phone.log.length).toBe(1);
                expect(log.some((line) => line.startsWith('Your turn: Read the screen'))).toBe(true);
                expect(log.includes('Downloading boot.img: 100%')).toBe(true);
            });
        });

        await it('ends when the person says that the step did not work', async () => {
            await onBench(async ({ root, phone, seams, system }) => {
                const read: InstallStep = { kind: 'person', text: () => 'Read the screen' };
                const backend = system({ providers: [provider([read, flashBoot])] });
                const jobs = join(root, 'jobs');
                const start = (more: object) =>
                    startSystemInstall(backend, { system: 'mobian', ...more }, jobs, () => 1);
                const { confirm } = (await start({ dry_run: true })) as PlanRecord;
                const { job } = (await start({ confirm })) as { job: string };
                const clock = {
                    now: seams.clock!.now,
                    sleep: async () => {
                        expect(continueSystemJob(job, 1, jobs, true)).toStrictEqual({
                            job,
                            step: 1,
                            continued: false,
                        });
                    },
                };
                const directory = join(jobs, job);
                const status = await finishJob(directory, (spec: JobSpec) =>
                    systemWorker(spec, directory, backend, () => undefined, clock),
                );
                expect(status.state).toBe('failed');
                expect(JSON.stringify(status)).toContain('ended the install here');
                expect(phone.log).toStrictEqual([]);
            });
        });

        await it('says that nobody saw the system start', async () => {
            await onBench(async ({ plan, system }) => {
                const chosen = { plan: plan([flashBoot]), port: '1-2' };
                const record = await runPlan(system(), chosen, {
                    confirm: installConfirmation(chosen.plan, '1-2'),
                });
                expect(record.next).toContain('cannot see whether the system starts');
            });
        });
    });
};

const filled = (kilobytes: number, value: number): Uint8Array => new Uint8Array(kilobytes * 1024).fill(value);

/** A made-up log of a bootloader; every value in it that names a phone is invented. */
const REFUSED_LOG = `Booting Into Recovery Mode
Serial Number: ${SERIAL}
avb_slot_verify.c: ERROR: recovery: Error verifying vbmeta image: invalid vbmeta header
LoadImageAndAuth failed: Load Error
Launching fastboot
`;
const STARTED_LOG = `Booting Into Mission Mode
Apply Overlay total time: 27 ms
Cmdline: quiet androidboot.serialno=${SERIAL} androidboot.cpuid=0xfeed1234 androidboot.dtbo_idx=3
soc FEED1234
`;

/** A FAT12 image with these files in its root, each of them larger than its text. */
function fatOf(files: Readonly<Record<string, string>>): Uint8Array {
    const SECTOR = 512;
    const data = new Uint8Array(64 * 1024);
    const view = new DataView(data.buffer);
    const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
    view.setUint16(11, SECTOR, true);
    // One file fits into one cluster of 4 kB, so no chain is needed.
    data.set([8, 1, 0, 1, 16, 0, 128, 0], 13);
    view.setUint16(22, 1, true);
    data.set([0x55, 0xaa], 510);
    const root = 2 * SECTOR;
    for (const [at, [name, text]] of Object.entries(files).entries()) {
        const entry = root + at * 32;
        const [first = '', end = ''] = name.toUpperCase().split('.');
        data.set(encode(first.padEnd(8) + end.padEnd(3)), entry);
        data[entry + 11] = 0x20;
        view.setUint16(entry + 26, at + 2, true);
        view.setUint32(entry + 28, 4096, true);
        data.set(encode(text), root + SECTOR + at * 4096);
    }
    return data;
}

const logPartition = (): Uint8Array =>
    fatOf({ 'UefiLog1.txt': REFUSED_LOG, 'UefiLog0.txt': STARTED_LOG, 'Other.txt': SERIAL });

const backups = async () => {
    await describe('a backup of what exists only in one phone', async () => {
        const rooted = (phone: FakePhone, root: FakePhone['root'] = 'adb'): void => {
            phone.root = root;
            phone.partitions.set('boot', filled(4, 1));
            phone.partitions.set('modemst1', filled(4, 0));
            phone.partitions.set('mdm1m9kefs1', filled(8, 2));
            phone.partitions.set('persist', filled(16, 3));
            phone.plug('adb');
        };

        await it('saves the partitions, leaves out the empty ones and gives root back', async () => {
            await onBench(async ({ phone, root, system, leases }) => {
                rooted(phone);
                expect((await systemPhones(system())).phones[0]?.backed_up).toBe(false);
                const record = await systemBackup(system(), {});
                expect(record.saved.map(({ partition }) => partition)).toStrictEqual([
                    'mdm1m9kefs1',
                    'persist',
                ]);
                expect(record.empty).toStrictEqual(['modemst1']);
                expect(record.failed).toStrictEqual([]);
                expect(record.notes.length).toBe(1);
                expect(JSON.stringify(record).includes(SERIAL)).toBe(false);
                expect(phone.log).toStrictEqual(['root', 'unroot']);
                expect(leases).toStrictEqual(['usb-1-2']);
                expect(readdirSync(join(root, 'backups'))).toStrictEqual([record.backup_id]);
                expect(readdirSync(record.path).sort()).toStrictEqual([
                    'backup.json',
                    'mdm1m9kefs1.img',
                    'persist.img',
                ]);
                expect(sha256Of(new Uint8Array(readFileSync(join(record.path, 'persist.img'))))).toBe(
                    sha256Of(filled(16, 3)),
                );
                expect((await systemPhones(system())).phones[0]?.backed_up).toBe(true);
            });
        });

        await it('takes root from su, and says what helps when there is none', async () => {
            await onBench(async ({ phone, system }) => {
                rooted(phone, 'su');
                expect((await systemBackup(system(), {})).saved.length).toBe(2);
                expect(phone.log).toStrictEqual([]);
                phone.root = 'none';
                expect(await failure(systemBackup(system(), {}))).toContain('Rooted debugging');
                phone.plug('fastboot');
                expect(await failure(systemBackup(system(), {}))).toContain('another mode');
            });
        });

        await it('says which partition was cut off or written to meanwhile', async () => {
            await onBench(async ({ phone, system }) => {
                rooted(phone);
                let value = 10;
                phone.afterRead = (name) => {
                    if (name === 'persist') phone.partitions.set(name, filled(16, (value += 1)));
                };
                const { backup } = await system().backup('1-2');
                expect(backup.parts.map(({ changing }) => changing)).toStrictEqual([false, false, true]);
                phone.afterRead = (name) => {
                    if (name === 'mdm1m9kefs1') phone.partitions.set(name, filled(8, 2));
                };
                const cut = await system({
                    run: async (argv, options) => {
                        const [program, ...args] = argv;
                        const result =
                            program === 'adb' ? phone.adb(args, options?.stdoutPath) : phone.fastboot(args);
                        const path = options?.stdoutPath;
                        if (path?.endsWith('mdm1m9kefs1.img')) writeFileSync(path, filled(4, 2));
                        return result;
                    },
                }).backup('1-2');
                expect(cut.backup.failed.map(({ partition }) => partition)).toStrictEqual(['mdm1m9kefs1']);
                expect(existsSync(join(cut.path, 'mdm1m9kefs1.img'))).toBe(false);
            });
        });

        await it('takes no more than a partition holds, and names no serial in an error', async () => {
            await onBench(async ({ phone, system }) => {
                rooted(phone);
                const limits: (number | undefined)[] = [];
                const { backup } = await system({
                    run: async (argv, options) => {
                        const [program, ...args] = argv;
                        if (program !== 'adb') return phone.fastboot(args);
                        const path = options?.stdoutPath;
                        const result = phone.adb(args, path);
                        if (path === undefined) return result;
                        limits.push(options?.maxFileBytes);
                        if (path.endsWith('mdm1m9kefs1.img')) writeFileSync(path, filled(12, 2));
                        return path.endsWith('modemst1.img')
                            ? answer('', `adb: device '${SERIAL}' not found`, 1)
                            : result;
                    },
                }).backup('1-2');
                expect(limits).toStrictEqual([4096, 8192, 16384]);
                expect(backup.parts.map(({ partition }) => partition)).toStrictEqual(['persist']);
                const errors = backup.failed.map(({ error }) => error).join(' | ');
                expect(errors).toContain('more than this partition holds');
                expect(errors.includes(SERIAL)).toBe(false);
            });
        });

        await it('leaves nothing behind when it fails', async () => {
            await onBench(async ({ phone, root, seams, system }) => {
                rooted(phone);
                phone.partitions.set('mdm1m9kefs1', filled(8, 0));
                phone.partitions.set('persist', filled(16, 0));
                expect(await failure(system().backup('1-2'))).toContain('empty');
                expect(readdirSync(join(root, 'backups'))).toStrictEqual([]);
                expect(phone.log).toStrictEqual(['root', 'unroot']);
                expect(listBackups({ backupsRoot: seams.backupsRoot as string })).toStrictEqual([]);
            });
        });

        await it('comes before an install, once, and is no condition for it', async () => {
            await onBench(async ({ phone, events, install }) => {
                rooted(phone);
                expect((await install(fromAndroid())).record.result).toBe('done');
                const kinds = events.map(({ kind }) => kind);
                expect(kinds.indexOf('backup-done') < kinds.indexOf('ready')).toBe(true);
                expect(phone.log.slice(0, 3)).toStrictEqual(['root', 'unroot', 'reboot bootloader']);
                events.length = 0;
                phone.plug('adb');
                await install(fromAndroid());
                expect(events.some(({ kind }) => kind === 'backup-done')).toBe(false);
            });
            await onBench(async ({ phone, events, install }) => {
                phone.plug('adb');
                expect((await install(fromAndroid())).record.result).toBe('done');
                const end = events.find(({ kind }) => kind === 'backup-done');
                expect((end as { problem?: string } | undefined)?.problem).toContain('Rooted debugging');
            });
        });

        const captured = (phone: FakePhone, root: FakePhone['root']): void => {
            rooted(phone, root);
            phone.partitions.set('modem_a', filled(4, 5));
            phone.partitions.set('modem_b', filled(4, 6));
            phone.partitions.set('userdata', filled(4, 7));
            phone.answers.push(
                { start: 'cat /proc/version', says: `Linux version 4.19.1 x\na.serialno=${SERIAL} b=1` },
                { start: 'dmesg', root: true, says: 'log' },
                { start: 'cat /sys/firmware/fdt', root: true, says: 'no tree' },
                { start: 'cat /proc/config.gz', says: 'config' },
            );
        };

        await it('of drivers takes the images of the slot in use, the facts and the calibration', async () => {
            await onBench(async ({ phone, system, leases }) => {
                captured(phone, 'adb');
                phone.partitions.set('vendor', filled(8, 8));
                const record = await systemCapture(system(), {});
                expect(record.images.map(({ partition }) => partition)).toStrictEqual([
                    'boot',
                    'modem_b',
                    'vendor',
                ]);
                expect([record.root, record.files]).toStrictEqual([true, undefined]);
                expect(record.facts).toContain('kernel-log.txt');
                expect(record.missing.find(({ name }) => name === 'device-tree.dtb')?.error).toContain(
                    'no device tree',
                );
                expect(readdirSync(record.path).includes('device-tree.dtb')).toBe(false);
                expect((await systemPhones(system())).phones[0]?.backed_up).toBe(true);
                expect(phone.log).toStrictEqual(['root', 'unroot']);
                expect(leases).toStrictEqual(['usb-1-2']);
                const page = readFileSync(record.hardware ?? '', 'utf8');
                expect(page).toContain('- Kernel: 4.19.1');
                expect(systemHardware(system(), {})).toStrictEqual({
                    capture_id: record.capture_id,
                    text: page,
                });
                for (const file of readdirSync(record.path)) {
                    expect(readFileSync(join(record.path, file)).includes(SERIAL)).toBe(false);
                }
            });
        });

        await it('of drivers keeps the masked logs of the bootloader and shows an extract', async () => {
            await onBench(async ({ phone, system }) => {
                captured(phone, 'adb');
                const without = await systemCapture(system(), {});
                expect(without.missing.some(({ name }) => name.startsWith('bootloader'))).toBe(false);
                expect(without.notes.length).toBe(1);
                phone.partitions.set('logfs', logPartition());
                const record = await systemCapture(system(), {});
                expect(record.facts.filter((name) => name.startsWith('bootloader'))).toStrictEqual([
                    'bootloader-log-0.txt',
                    'bootloader-log-1.txt',
                ]);
                const notes = record.notes.join('\n');
                expect(notes).toContain('refused the image for recovery: invalid vbmeta header');
                expect(notes).toContain('started the installed system');
                expect(notes).toContain('Overlay total time: 27 ms');
                expect(notes).toContain('androidboot.dtbo_idx=3');
                expect(JSON.stringify(record).includes(SERIAL)).toBe(false);
                expect(record.images.some(({ partition }) => partition === 'logfs')).toBe(false);
                expect(readdirSync(record.path).filter((name) => name.startsWith('logfs'))).toStrictEqual([]);
                for (const file of ['bootloader-log-0.txt', 'bootloader-log-1.txt']) {
                    const path = join(record.path, file);
                    expect(statSync(path).mode & 0o777).toBe(0o600);
                    for (const secret of [SERIAL, 'feed1234'])
                        expect(readFileSync(path, 'utf8').toLowerCase().includes(secret.toLowerCase())).toBe(
                            false,
                        );
                }
                // A partition nobody formatted has nothing to say either.
                phone.partitions.set('logfs', filled(64, 9));
                const blank = await systemCapture(system(), {});
                expect(blank.missing.some(({ name }) => name.startsWith('bootloader'))).toBe(false);
            });
        });

        await it('that is not there is a usage error that names the ones that are', async () => {
            await onBench(async ({ phone, system }) => {
                expect(() => systemHardware(system(), {})).toThrow();
                captured(phone, 'adb');
                const { capture_id: id } = await systemCapture(system(), {});
                let said = '';
                try {
                    systemHardware(system(), { capture: '../backups' });
                } catch (error) {
                    said = (error as Error).message;
                }
                expect(said).toContain(id);
            });
        });

        await it('of drivers is compared with another one of the same phone', async () => {
            await onBench(async ({ root, system }) => {
                expect(await failure(systemCompare(system(), {}))).toContain('no two captures');
                const store = (id: string, boot: string, files: Record<string, string>): void => {
                    const path = join(root, 'captures', id);
                    const tree = join(root, `tree-${id}`);
                    mkdirSync(path, { recursive: true, mode: 0o700 });
                    for (const [name, words] of Object.entries(files)) {
                        mkdirSync(join(tree, name, '..'), { recursive: true });
                        writeFileSync(join(tree, name), words);
                    }
                    execFileSync('tar', ['-cf', join(path, 'driver-files.tar'), '-C', tree, 'vendor']);
                    writeFileSync(join(path, 'boot.img'), boot);
                    const capture = {
                        codename: 'fajita',
                        system: id,
                        createdAt: id,
                        images: [{ partition: 'boot', kind: 'start', bytes: boot.length, sha256: boot }],
                        files: { name: 'driver-files.tar' },
                        facts: [],
                    };
                    writeFileSync(join(path, 'capture.json'), JSON.stringify(capture), { mode: 0o600 });
                };
                store('2026-1', 'kernel', {
                    'vendor/firmware/a.mbn': 'one',
                    'vendor/lib/b.so': 'old',
                    'vendor/c': 'c',
                });
                store('2026-2', 'kernel\0\0', {
                    'vendor/firmware/a.mbn': 'one',
                    'vendor/lib/b.so': 'new',
                    'vendor/d.ko': 'd',
                });
                const record = await systemCompare(system(), {});
                expect([record.first.capture_id, record.second.capture_id]).toStrictEqual([
                    '2026-1',
                    '2026-2',
                ]);
                expect(record.images).toStrictEqual([{ partition: 'boot', result: 'same' }]);
                expect(record.missing).toStrictEqual([]);
                expect(record.drivers).toStrictEqual([
                    {
                        partition: 'vendor',
                        same: 1,
                        areas: {
                            libraries: { changed: 1 },
                            other: { 'only first': 1 },
                            'kernel modules': { 'only second': 1 },
                        },
                        files: [],
                    },
                ]);
                const listed = systemFiles(system(), { capture: '2026-2', partition: 'vendor' });
                expect(listed.files.map((one) => one.path).sort()).toStrictEqual([
                    'd.ko',
                    'firmware/a.mbn',
                    'lib/b.so',
                ]);
                const to = join(root, 'out');
                const copied = systemFiles(system(), { capture: '2026-2', path: 'b.so', to });
                expect([copied.files.length, copied.bytes, copied.missing.length]).toStrictEqual([1, 3, 0]);
                expect(readFileSync(join(to, 'vendor/lib/b.so'), 'utf8')).toBe('new');
                const again = (async () => systemFiles(system(), { capture: '2026-2', to }))();
                expect(await failure(again)).toContain('not empty');
                // A capture can come from somebody else: no name in it leads out of the directory.
                const tar = join(root, 'captures/2026-2/driver-files.tar');
                const tree = join(root, 'tree-2026-2');
                for (const [name, listed, failed] of [
                    ['../outside/d.ko', 0, 0],
                    ['vendor/../../outside.ko', 0, 1],
                    ['vendor//tmp/../../d.ko', 0, 1],
                ] as const) {
                    execFileSync('tar', [
                        '-cPf',
                        tar,
                        '-C',
                        tree,
                        '--transform',
                        `s,.*,${name},`,
                        'vendor/d.ko',
                    ]);
                    const place = join(root, `out-${failed}-${name.length}`);
                    const held = systemFiles(system(), { capture: '2026-2', to: place });
                    expect([held.files.length, held.missing.length]).toStrictEqual([listed, failed]);
                    expect(readdirSync(place)).toStrictEqual([]);
                }
                expect(existsSync(join(root, 'outside.ko')) || existsSync(join(root, 'outside'))).toBe(false);
                const some = await systemCompare(system(), { area: 'libraries' });
                expect(some.drivers[0]?.files.map(({ path }) => path)).toStrictEqual(['lib/b.so']);
                expect(
                    await failure(systemCompare(system(), { first: '2026-1', second: '2026-1' })),
                ).toContain('not the same');
            });
        });

        await it('says whether the phone would start a boot image', async () => {
            await onBench(async ({ root, system }) => {
                const bootImage = (pageSize: number): Uint8Array => {
                    const data = new Uint8Array(4 * 4096);
                    const view = new DataView(data.buffer);
                    data.set(new TextEncoder().encode('ANDROID!'));
                    view.setUint32(8, 100, true);
                    view.setUint32(36, pageSize, true);
                    view.setUint32(40, 2, true);
                    data.set(new TextEncoder().encode('a\x1bb'), 64);
                    return data;
                };
                const file = join(root, 'my.img');
                writeFileSync(file, bootImage(2048));
                const alone = systemBootCheck(system(), { image: file });
                expect([alone.capture_id, alone.may_start, alone.command_line]).toStrictEqual([
                    undefined,
                    false,
                    'a?b',
                ]);
                const path = join(root, 'captures', '2026-1');
                mkdirSync(path, { recursive: true, mode: 0o700 });
                writeFileSync(join(path, 'boot_a.img'), bootImage(4096));
                writeFileSync(join(path, 'kernel.txt'), 'androidboot.dtbo_idx=1');
                const capture = {
                    codename: 'fajita',
                    createdAt: '1',
                    system: '',
                    images: [{ partition: 'boot_a', kind: 'start', bytes: 1, sha256: '' }],
                    facts: ['kernel.txt'],
                };
                writeFileSync(join(path, 'capture.json'), JSON.stringify(capture), { mode: 0o600 });
                const known = systemBootCheck(system(), { image: file });
                expect(known.capture_id).toBe('2026-1');
                expect(known.findings.map(({ kind }) => kind)).toStrictEqual(['look', 'stop']);
                const recovery = systemBootCheck(system(), { image: file, partition: 'recovery' });
                expect(recovery.findings.map(({ text }) => text).join('\n')).toContain('no AVB footer');
                expect(await failure((async () => systemBootCheck(system(), { image: '/no' }))())).toContain(
                    'no file',
                );
            });
        });

        await it('knows how large an image for the recovery has to be', async () => {
            await onBench(async ({ root, system }) => {
                const tree = new Uint8Array(56);
                const words = new DataView(tree.buffer);
                [0xd00dfeed, 56, 40, 56, 0, 17, 0, 0, 0, 0, 1, 0, 2, 9].forEach((value, at) =>
                    words.setUint32(at * 4, value),
                );
                const dtbo = new Uint8Array(4096);
                const table = new DataView(dtbo.buffer);
                [0xd7b7ab1e, 120, 32, 32, 1, 32, 4096, 0, 56, 64].forEach((value, at) =>
                    table.setUint32(at * 4, value),
                );
                dtbo.set(tree, 64);
                const image = new Uint8Array(3 * 4096);
                const header = new DataView(image.buffer);
                image.set(new TextEncoder().encode('ANDROID!'));
                for (const [at, value] of [
                    [8, 100],
                    [36, 4096],
                    [40, 2],
                    [1648, 56],
                ] as const) {
                    header.setUint32(at, value, true);
                }
                image.set(tree, 2 * 4096);
                const sum = new GLib.Checksum(GLib.ChecksumType.SHA1);
                for (const part of [image.slice(4096, 4196), undefined, undefined, undefined, tree]) {
                    if (part !== undefined) sum.update(part);
                    const size = new Uint8Array(4);
                    new DataView(size.buffer).setUint32(0, part?.length ?? 0, true);
                    sum.update(size);
                }
                image.set(
                    (sum.get_string().match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16)),
                    576,
                );
                const files = { boot: join(root, 'boot.img'), dtbo: join(root, 'dtbo.img') };
                writeFileSync(files.boot, image);
                writeFileSync(files.dtbo, dtbo);
                const make = (name: string, more: { capture?: string; bytes?: number } = {}) =>
                    systemBootForRecovery(system(), { ...files, to: join(root, name), ...more });
                expect(await failure(make('new.img'))).toContain('--size');
                const own = await make('own.img', { bytes: 65536 });
                expect([own.bytes, own.capture_id, own.overlays]).toStrictEqual([65536, undefined, 1]);

                const path = join(root, 'captures', '2026-1');
                mkdirSync(path, { recursive: true, mode: 0o700 });
                const capture = {
                    codename: 'fajita',
                    createdAt: '1',
                    system: '',
                    images: [{ partition: 'recovery_a', kind: 'start', bytes: 131072, sha256: '' }],
                    facts: ['kernel.txt'],
                };
                writeFileSync(join(path, 'capture.json'), JSON.stringify(capture), { mode: 0o600 });
                const record = await make('new.img');
                expect([record.bytes, record.capture_id, record.codename]).toStrictEqual([
                    131072,
                    '2026-1',
                    'fajita',
                ]);
                const written = new Uint8Array(readFileSync(record.file));
                expect([written.length, sha256Of(written)]).toStrictEqual([131072, record.sha256]);
                expect(new TextDecoder().decode(written.slice(-64, -60))).toBe('AVBf');
                expect(record.findings.some(({ kind }) => kind === 'stop')).toBe(false);

                expect(await failure(make('new.img'))).toContain('already');
                expect(await failure(make('boot.img'))).toContain('already');
                expect(sha256Of(new Uint8Array(readFileSync(files.boot)))).toBe(sha256Of(image));
                expect(await failure(make('none/new.img'))).toContain('no folder');
                expect(await failure(make('x.img', { capture: '2026-1', bytes: 65536 }))).toContain('either');
                expect(await failure(make('x.img', { bytes: 8192 }))).toContain('needs');
                expect(existsSync(join(root, 'x.img'))).toBe(false);
            });
        });

        await it('of drivers takes no more text than a fact can be', async () => {
            await onBench(async ({ phone, system }) => {
                captured(phone, 'adb');
                phone.answers.push({ start: 'cat /proc/mounts', says: 'x'.repeat(9 * 1024 * 1024) });
                const record = await systemCapture(system(), {});
                expect(record.missing.some(({ name }) => name === 'mounts.txt')).toBe(true);
                expect(record.facts.includes('mounts.txt')).toBe(false);
            });
        });

        await it('of drivers comes out of a download, also from a sparse super image', async () => {
            await onBench(async ({ root, phone, seams, site, system }) => {
                const sparse = new Uint8Array(28);
                const head = new DataView(sparse.buffer);
                head.setUint32(0, 0xed26ff3a, true);
                head.setUint32(12, 4096, true);
                head.setUint32(16, 2, true);
                site.files.set('/super.img', sparse);
                const image = (role: string, path: string, bytes: Uint8Array): ImageFile => ({
                    role,
                    name: path,
                    url: `${ORIGIN}/${path}`,
                    check: { kind: 'sha256', sha256: sha256Of(bytes) },
                });
                const files = [
                    image('boot', 'boot.img', new TextEncoder().encode(BOOT)),
                    image('userdata', 'userdata.img', new Uint8Array()),
                    image('super', 'super.img', sparse),
                ];
                const run: SystemsSeams['run'] = async (argv, options) => {
                    const [program, ...args] = argv;
                    const last = args.at(-1) as string;
                    if (program === 'simg2img') writeFileSync(last, filled(8, 0));
                    else if (program === 'lpunpack') {
                        if (args[0] !== '--partition=vendor_a') return answer('', 'not found', 1);
                        writeFileSync(join(last, 'vendor_a.img'), filled(4, 9));
                    } else return seams.run!(argv, options);
                    return answer();
                };
                const { path, capture } = await system({ run }).captureRelease(releaseOf(files));
                expect(capture.images.map(({ partition, kind }) => [partition, kind])).toStrictEqual([
                    ['boot', 'start'],
                    ['vendor_a', 'drivers'],
                ]);
                expect(capture.missing).toStrictEqual([]);
                expect(readdirSync(path).sort()).toStrictEqual(['boot.img', 'capture.json', 'vendor_a.img']);
                expect(site.requests.includes('/userdata.img')).toBe(false);
                expect(phone.log).toStrictEqual([]);
                expect(readdirSync(join(root, 'cache', 'work'))).toStrictEqual([]);

                for (const [name, member] of [
                    ['../boot.img', 'd/boot.img'],
                    ['a.tgz', '/etc/hostname'],
                    ['a.tgz', '../../boot.img'],
                ] as const) {
                    const bad: ImageFile = {
                        ...image('boot', name, sparse),
                        unpack: { kind: 'tar.gz', member, bytes: 1 },
                    };
                    const asked = site.requests.length;
                    expect(await failure(system({ run }).captureRelease(releaseOf([bad])))).toContain(
                        'plain file name',
                    );
                    expect(site.requests.length).toBe(asked);
                }

                const without = await system({
                    run: async (argv, options) => {
                        if (argv[0] === 'simg2img') throw new Error(`no such program ${root}`);
                        return seams.run!(argv, options);
                    },
                }).captureRelease(releaseOf(files));
                expect(without.capture.images.length).toBe(1);
                expect(without.capture.missing[0]?.error).toContain('simg2img is missing');
            });
        });

        await it('of drivers comes out of an update package of both forms', async () => {
            await onBench(async ({ root, seams, site, system }) => {
                const made = runProgram([
                    'python3',
                    '-I',
                    '-c',
                    `
import bz2, hashlib, lzma, struct, sys, zipfile
def varint(n):
    out = b''
    while n > 127: out += bytes([n % 128 + 128]); n //= 128
    return out + bytes([n])
def field(number, value):
    if isinstance(value, int): return varint(number * 8) + varint(value)
    return varint(number * 8 + 2) + varint(len(value)) + value
block = lambda letter: letter * 4096
image = block(b'a') + bytes(4096) + block(b'c') + block(b'd') + block(b'e') + block(b'f')
data, operations = b'', b''
for kind, packed, extents in [
    (8, lzma.compress(block(b'd') + block(b'a')), [(3, 1), (0, 1)]),
    (0, block(b'c'), [(2, 1)]),
    (8, lzma.compress(block(b'e')), [(4, 1)]),
    (1, bz2.compress(block(b'f')), [(5, 1)]),
    (6, b'', [(1, 1)]),
]:
    operations += field(8, field(1, kind) + field(2, len(data)) + field(3, len(packed))
        + b''.join(field(6, field(1, start) + field(2, count)) for start, count in extents))
    data += packed
def payload(sha256):
    manifest = b''.join(field(13, field(1, name) + operations + field(7, field(1, len(image)) + field(2, sha256)))
        for name in (b'vendor', b'system'))
    return b'CrAU' + struct.pack('>QQI', 2, len(manifest), 5) + manifest + b'other' + data
for name, sha256 in ('new.zip', hashlib.sha256(image).digest()), ('bad.zip', bytes(32)):
    with zipfile.ZipFile(sys.argv[1] + '/' + name, 'w') as z: z.writestr('payload.bin', payload(sha256))
with zipfile.ZipFile(sys.argv[1] + '/old.zip', 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('boot.img', b'boot')
    z.writestr('system.new.dat.br', b'no')
    z.writestr('system.transfer.list', 'no')
    z.writestr('vendor.new.dat.br', image[8192:] + image[:4096])
    z.writestr('vendor.transfer.list', '4\\n5\\n0\\n0\\nerase 2,0,6\\nnew 2,2,6\\nnew 2,0,1\\n')
open(sys.argv[1] + '/image', 'wb').write(image)
`,
                    root,
                ]);
                expect(made.stderr).toBe('');
                const image = sha256Of(new Uint8Array(readFileSync(join(root, 'image'))));
                // Not every computer has brotli; here it gets data that is not packed.
                const run: SystemsSeams['run'] = async (argv, options) =>
                    seams.run!(argv[0] === 'brotli' ? ['cat', argv.at(-1) as string] : argv, options);
                const open = (name: string): ReturnType<ReturnType<typeof system>['captureRelease']> => {
                    const bytes = new Uint8Array(readFileSync(join(root, name)));
                    site.files.set(`/${name}`, bytes);
                    const check = { kind: 'sha256', sha256: sha256Of(bytes) } as const;
                    const file = (role: string): ImageFile => ({
                        role,
                        name,
                        url: `${ORIGIN}/${name}`,
                        check,
                    });
                    return system({ run }).captureRelease(releaseOf([file('boot'), file('package')]));
                };
                const images = async (name: string): Promise<(readonly [string, string])[]> =>
                    (await open(name)).capture.images.map(({ partition, sha256 }) => [partition, sha256]);
                expect(await images('new.zip')).toStrictEqual([['vendor', image]]);
                expect(await images('old.zip')).toStrictEqual([
                    ['boot', sha256Of(new TextEncoder().encode('boot'))],
                    ['vendor', image],
                ]);
                expect(await failure(open('bad.zip'))).toContain('damaged');
                expect(readdirSync(join(root, 'cache', 'work'))).toStrictEqual([]);
                expect(readdirSync(join(root, 'captures')).length).toBe(2);
            });
        });

        await it('of drivers takes the files everybody may read when there is no root', async () => {
            await onBench(async ({ root, phone, system }) => {
                captured(phone, 'none');
                classFiles(join(root, 'tar'))('vendor', { 'touch.fw': 'x' });
                const tar = join(root, 'vendor.tar');
                runProgram(['tar', '-cf', tar, '-C', join(root, 'tar'), 'vendor']);
                const whole = new Uint8Array(readFileSync(tar));
                phone.answers.push({ start: 'tar -cf', says: whole });
                const record = await systemCapture(system(), {});
                expect([record.root, record.images.length]).toStrictEqual([false, 0]);
                expect(record.files).toStrictEqual({ name: 'driver-files.tar', bytes: whole.length });
                expect(record.missing.some(({ name }) => name === 'kernel-log.txt')).toBe(true);
                expect(record.notes[0]).toContain('no root');
                expect(existsSync(join(root, 'backups'))).toBe(false);
            });
        });

        await it('passes only plain names to a command for root', async () => {
            const list = [
                '   8  1  64 sda1',
                '   8  2  1048576 sda2',
                'lrwxrwxrwx 1 root root 15 1970-07-16 01:15 persist -> /dev/block/sda1',
                'lrwxrwxrwx 1 root root 15 1970-07-16 01:15 efs -> /dev/block/sda1;reboot',
                'lrwxrwxrwx 1 root root 15 1970-07-16 01:15 nvram -> /dev/block/../sda1',
                'lrwxrwxrwx 1 root root 15 1970-07-16 01:15 nvdata -> /dev/block/sda2',
                'lrwxrwxrwx 1 root root 15 1970-07-16 01:15 fsg -> /dev/block/sda9',
            ].join('\r\n');
            expect(parsePartitions(list, () => true, 1e6)).toStrictEqual([
                { partition: 'persist', path: '/dev/block/sda1', bytes: 65536 },
            ]);
        });
    });
};

const tries = async () => {
    const USUAL = 'Linux version 4.19.1 (a@b) #1';
    const KEPT = `[    0.0] Linux version 7.1.0 (me@pc) #2\n[    0.0] Kernel command line: androidboot.serialno=${SERIAL} androidboot.cpuid=0xfeed1234\n[    1.0] soc: feed1234\n[    2.0] x1 : 0000000000000040\n[    3.0] Kernel panic`;

    /** A boot image of version 3, or one of version 2 without a device tree, which cannot start. */
    const bootImage = (version = 3): Uint8Array => {
        const data = new Uint8Array(4 * 4096);
        const view = new DataView(data.buffer);
        data.set(new TextEncoder().encode('ANDROID!'));
        view.setUint32(8, 100, true);
        if (version < 3) view.setUint32(36, 4096, true);
        view.setUint32(40, version, true);
        return data;
    };

    /** The bench with an image and a capture of the phone. */
    const onTry = (work: (bench: Bench, image: string) => Promise<void>, codename = 'fajita') =>
        onBench(async (bench) => {
            const { root, phone } = bench;
            const path = join(root, 'captures', '2026-1');
            mkdirSync(path, { recursive: true, mode: 0o700 });
            writeFileSync(join(path, 'kernel.txt'), `${USUAL}\n`);
            const capture = { codename, createdAt: '1', system: '', images: [], facts: ['kernel.txt'] };
            writeFileSync(join(path, 'capture.json'), JSON.stringify(capture), { mode: 0o600 });
            const image = join(root, 'my.img');
            writeFileSync(image, bootImage());
            phone.answers.push({ start: 'cat /proc/version', says: USUAL });
            await work(bench, image);
        });

    const start = async ({ system }: Bench, image: string, seconds?: number) => {
        const plan = await systemTryPlan(system(), { image });
        return systemTry(system(), plan, { confirm: tryConfirmation(plan), seconds });
    };

    /** The image is taken, and the phone leaves the bus 2 s later. */
    const boots = (phone: FakePhone, then: () => void): void => {
        phone.onBoot = () => {
            phone.after(2, () => phone.unplug());
            then();
            return answer('', 'OKAY');
        };
    };

    const keeps = (phone: FakePhone, log: string): void => {
        phone.root = 'adb';
        phone.answers.push(
            {
                start: 'ls /sys/fs/pstore/',
                root: true,
                says: 'console-ramoops-0\npmsg-ramoops-0\n',
            },
            { start: 'cat /sys/fs/pstore/console-ramoops-0', root: true, says: log },
        );
    };

    await describe('a try of a boot image', async () => {
        await it('starts it from Android, and keeps the masked log of the crash', async () => {
            await onTry(async (bench, image) => {
                const { phone, root, leases } = bench;
                phone.plug('adb');
                keeps(phone, KEPT);
                boots(phone, () => {
                    phone.after(7, () => phone.plugGadget('d001', `My phone ${SERIAL}`));
                    phone.after(12, () => phone.unplug());
                    phone.after(40, () => phone.plug('adb'));
                });
                const record = await start(bench, image);
                expect(record.result).toBe('came back');
                expect(record.usb).toStrictEqual([
                    { seconds: 2 },
                    { seconds: 7, id: '18d1:d001', product: 'My phone <removed>' },
                    { seconds: 12 },
                    { seconds: 40, id: '18d1:d00d', product: 'Android' },
                ]);
                expect(phone.log).toStrictEqual(['reboot bootloader', 'boot my.img', 'root', 'unroot']);
                expect(leases).toStrictEqual(['fajita', 'usb-1-2']);
                const directory = join(root, 'tries', record.try_id);
                expect(record.logs).toStrictEqual([join(directory, 'console-ramoops-0.txt')]);
                expect(readdirSync(directory).sort()).toStrictEqual(['console-ramoops-0.txt', 'try.json']);
                expect(readdirSync(join(root, 'tries'))).toStrictEqual([record.try_id]);
                expect(statSync(directory).mode & 0o777).toBe(0o700);
                for (const name of readdirSync(directory)) {
                    expect(statSync(join(directory, name)).mode & 0o777).toBe(0o600);
                    const text = readFileSync(join(directory, name), 'utf8');
                    for (const secret of [SERIAL, 'feed1234']) expect(text.includes(secret)).toBe(false);
                }
                const log = readFileSync(record.logs[0] ?? '', 'utf8');
                expect(log).toContain('x1 : 0000000000000040');
                expect(JSON.stringify(record).includes(SERIAL)).toBe(false);
            });
        });

        await it('says that a log comes from the installed system, or that there is none', async () => {
            for (const [log, note] of [
                [`[    0.0] ${USUAL}\n`, 'not from the image'],
                ['', 'was not saved'],
            ] as const) {
                await onTry(async (bench, image) => {
                    keeps(bench.phone, log);
                    boots(bench.phone, () => bench.phone.after(30, () => bench.phone.plug('adb')));
                    const record = await start(bench, image);
                    expect(record.result).toBe('came back');
                    expect(record.notes.join('\n')).toContain(note);
                });
            }
            await onTry(async (bench, image) => {
                boots(bench.phone, () => bench.phone.after(30, () => bench.phone.plug('adb')));
                const record = await start(bench, image);
                expect(record.logs).toStrictEqual([]);
                expect(record.notes.join('\n')).toContain('system-try --log');
            });
        });

        await it('says why the bootloader refused, when the phone is back and kept its log', async () => {
            await onTry(async (bench, image) => {
                const { phone, root } = bench;
                keeps(phone, KEPT);
                phone.partitions.set('logfs', logPartition());
                boots(phone, () => phone.after(30, () => phone.plug('adb')));
                const record = await start(bench, image);
                expect(record.logs.map((path) => path.replace(/.*\//, ''))).toStrictEqual([
                    'console-ramoops-0.txt',
                    'bootloader-log-0.txt',
                    'bootloader-log-1.txt',
                ]);
                expect(record.notes.slice(1, 3)).toStrictEqual([
                    'In start 1 (0 is the newest) the bootloader refused the image for recovery: invalid vbmeta header.',
                    '  Booting Into Recovery Mode',
                ]);
                expect(JSON.stringify(record).includes(SERIAL)).toBe(false);
                for (const file of record.logs) {
                    expect(readFileSync(file, 'utf8').includes(SERIAL)).toBe(false);
                }
                expect(readdirSync(join(root, 'tries', record.try_id)).includes('logfs.raw')).toBe(false);
                // One of long ago says nothing about this image.
                phone.partitions.set('logfs', fatOf({ 'UefiLog4.txt': REFUSED_LOG }));
                phone.plug('fastboot');
                expect((await start(bench, image)).notes.join('\n').includes('refused')).toBe(false);
            });
        });

        await it('sees a refusal, by the word of the bootloader or by its quick return', async () => {
            await onTry(async (bench, image) => {
                bench.phone.onBoot = () => answer('', "FAILED (remote: 'bad image')", 1);
                const record = await start(bench, image);
                expect([record.result, record.said]).toStrictEqual([
                    'refused',
                    "FAILED (remote: 'bad image')",
                ]);
            });
            await onTry(async (bench, image) => {
                boots(bench.phone, () => bench.phone.after(8, () => bench.phone.plug('fastboot')));
                expect((await start(bench, image)).result).toBe('refused');
            });
            // Later it is a system that ended.
            await onTry(async (bench, image) => {
                boots(bench.phone, () => bench.phone.after(40, () => bench.phone.plug('fastboot')));
                expect((await start(bench, image)).result).toBe('came back');
            });
        });

        await it('watches a system that runs, and one that shows nothing', async () => {
            await onTry(async (bench, image) => {
                boots(bench.phone, () => bench.phone.after(5, () => bench.phone.plugGadget('d001', 'Linux')));
                expect((await start(bench, image, 10)).result).toBe('runs');
            });
            await onTry(async (bench, image) => {
                boots(bench.phone, () => undefined);
                const record = await start(bench, image, 10);
                expect([record.result, record.usb]).toStrictEqual(['silent', [{ seconds: 2 }]]);
            });
            // An Android with another kernel is the image itself.
            await onTry(async (bench, image) => {
                const { phone } = bench;
                boots(phone, () => {
                    phone.answers.unshift({ start: 'cat /proc/version', says: 'Linux version 7.1.0 x' });
                    phone.after(20, () => phone.plug('adb'));
                });
                expect((await start(bench, image, 30)).result).toBe('runs');
            });
        });

        await it('does not touch the phone without a good image, a capture and a yes', async () => {
            await onTry(async (bench, image) => {
                const { system, phone } = bench;
                const plan = await systemTryPlan(system(), { image });
                expect(await failure(systemTry(system(), plan, {}))).toContain('TRY ');
                writeFileSync(image, bootImage(2));
                expect(
                    await failure(systemTry(system(), plan, { confirm: tryConfirmation(plan) })),
                ).toContain('changed');
                expect(await failure(systemTryPlan(system(), { image }))).toContain('no device tree');
                expect(await failure(systemTryPlan(system(), { image, seconds: 1 }))).toContain('5 to 600');
                expect(phone.log).toStrictEqual([]);
            });
            await onTry(async ({ system }, image) => {
                expect(await failure(systemTryPlan(system(), { image }))).toContain('system-capture');
            }, 'enchilada');
        });

        await it('starts the image that was agreed to, also when the file changes meanwhile', async () => {
            await onTry(async (bench, image) => {
                const { phone, root, seams } = bench;
                phone.plug('adb');
                phone.onReboot = () => {
                    writeFileSync(image, bootImage(2));
                    return 'fastboot';
                };
                boots(phone, () => undefined);
                let sent = '';
                const run: SystemsSeams['run'] = async (argv, options) => {
                    if (argv[3] === 'boot') sent = sha256Of(new Uint8Array(readFileSync(argv[4] ?? '')));
                    return (seams.run as SystemsSeams['run'])(argv, options);
                };
                const system = bench.system({ run });
                const plan = await systemTryPlan(system, { image });
                await systemTry(system, plan, { confirm: tryConfirmation(plan), seconds: 5 });
                expect(sent).toBe(plan.sha256);
                expect(sha256Of(new Uint8Array(readFileSync(image))) === sent).toBe(false);
                const left = readdirSync(join(root, 'cache'), { recursive: true }).map(String);
                expect(left.some((name) => name.endsWith('my.img'))).toBe(false);
            });
        });

        await it('refuses a locked phone, an unknown one and another one', async () => {
            await onTry(async (bench, image) => {
                bench.phone.vars = { unlocked: 'no' };
                expect(await failure(start(bench, image))).toContain('is locked');
                bench.phone.vars = {};
                expect(await failure(start(bench, image))).toContain('does not say whether');
                bench.phone.vars = { unlocked: 'yes' };
                bench.phone.codename = 'sdm845';
                expect(await failure(start(bench, image))).toContain('does not say which model');
                expect(bench.phone.log).toStrictEqual([]);
            });
            for (const change of [{ serial: 'OTHER0002' }, { codename: 'enchilada' }]) {
                await onTry(async (bench, image) => {
                    const { phone } = bench;
                    phone.plug('adb');
                    phone.onReboot = () => {
                        phone.unplug();
                        Object.assign(phone, change);
                        return 'fastboot';
                    };
                    expect(await failure(start(bench, image))).toContain(
                        'serial' in change ? 'another phone' : 'is not a',
                    );
                    expect(phone.log).toStrictEqual(['reboot bootloader']);
                });
            }
        });

        await it('fetches the log later, and keeps no empty directory', async () => {
            await onTry(async ({ phone, root, system }) => {
                phone.plug('adb');
                phone.root = 'adb';
                const none = await systemTryLog(system(), {});
                expect([none.logs, none.path]).toStrictEqual([[], undefined]);
                expect(none.notes.join('')).toContain('kept no log');
                expect(readdirSync(join(root, 'tries'))).toStrictEqual([]);
                keeps(phone, KEPT);
                const { logs, path } = await systemTryLog(system(), {});
                expect(logs).toStrictEqual([`${path}/console-ramoops-0.txt`]);
                expect(readFileSync(logs[0] ?? '', 'utf8').includes(SERIAL)).toBe(false);
                phone.partitions.set('logfs', logPartition());
                // Without the log of a kernel that of the bootloader still counts.
                phone.answers.splice(0);
                const later = await systemTryLog(system(), {});
                expect(later.logs.length).toBe(2);
                expect(later.notes[0]).toContain('refused the image for recovery');
                expect(later.notes.join('\n')).toContain('kernel kept no log');
                phone.plug('fastboot');
                expect(await failure(systemTryLog(system(), {}))).toContain('another mode');
            });
        });
    });
};

const linuxPhones = async () => {
    const TREE = '/sys/firmware/devicetree/base';
    /** What a phone with Linux answers, by a part of the command. */
    const ANSWERS: readonly (readonly [string, string])[] = [
        [
            'echo "uid=',
            `uid=1000\nname=kim\nname=kims-phone\nsecret=${SERIAL}\nmodel=OnePlus 6T\ncompatible=oneplus,fajita qcom,sdm845 \ncmdline=quiet`,
        ],
        ['cat /proc/version', 'Linux version 7.1.0 (kim@laptop) #1\nquiet'],
        ['os-release', 'PRETTY_NAME="Mobian"\n'],
        ['dmesg', `[ 1.0] Booting Linux\n[ 2.0] kims-phone ${SERIAL} 192.168.1.7 aa:bb:cc:dd:ee:ff\n`],
        [
            '/sys/bus/i2c/',
            `/sys/bus/i2c/devices/5-0038|x|rmi4_i2c|syna,rmi4 |${TREE}/soc@0/i2c@a80000/touch@38`,
        ],
        ['find ', `${TREE}/soc@0/i2c@a80000/touch@38||syna,rmi4 `],
    ];

    /** The bench with an SSH in place of the real one; `calls` are its command lines. */
    const onLinux = (
        work: (
            system: ReturnType<Bench['system']>,
            calls: (readonly string[])[],
            bench: Bench,
            answers: Map<string, string>,
        ) => Promise<void>,
        broken?: ProgramResult,
    ) =>
        onBench(async (bench) => {
            const calls: (readonly string[])[] = [];
            const answers = new Map(ANSWERS);
            const run: SystemsSeams['run'] = async (argv, options) => {
                if (argv[0] !== 'ssh') throw new Error(`unexpected program ${argv[0]}`);
                calls.push(argv);
                const command = argv.at(-1) ?? '';
                const found = [...answers].find(([part]) => command.includes(part))?.[1];
                const result = broken ?? answer(found ?? '', found === undefined ? 'kim may not' : '');
                if (options?.stdoutPath === undefined) return result;
                writeFileSync(options.stdoutPath, result.stdout);
                return { ...result, stdout: '' };
            };
            await work(bench.system({ run }), calls, bench, answers);
        });

    await describe('a phone that runs Linux', async () => {
        await it('is captured over SSH, without names and addresses', async () => {
            await onLinux(async (system, calls, { root, leases }) => {
                const record = await systemCaptureLinux(system, { host: 'kim@phone' });
                expect([record.codename, record.system, record.root, record.images]).toStrictEqual([
                    'fajita',
                    'Mobian, Linux 7.1.0',
                    false,
                    [],
                ]);
                expect(record.facts).toStrictEqual([
                    'kernel.txt',
                    'os-release.txt',
                    'kernel-log.txt',
                    'chips.txt',
                    'tree-nodes.txt',
                ]);
                expect(record.missing.find(({ name }) => name === 'deferred.txt')?.error).toBe(
                    '<removed> may not',
                );
                for (const argv of calls) {
                    for (const option of [
                        'BatchMode=yes',
                        'ForwardAgent=no',
                        'ForwardX11=no',
                        'ConnectTimeout=10',
                    ])
                        expect(argv.includes(option)).toBe(true);
                    expect(argv.at(-2)).toBe('kim@phone');
                }
                expect(leases.length).toBe(1);
                expect(readdirSync(join(root, 'captures'))).toStrictEqual([record.capture_id]);
                for (const file of readdirSync(record.path)) {
                    const path = join(record.path, file);
                    expect(statSync(path).mode & 0o777).toBe(0o600);
                    const text = readFileSync(path, 'utf8');
                    for (const own of [SERIAL, 'kim', 'laptop', '192.168', 'aa:bb'])
                        expect(text.includes(own)).toBe(false);
                }
                expect(systemHardware(system, {}).text).toContain('rmi4_i2c');
            });
        });

        await it('gives the logs of its bootloader to root', async () => {
            await onBench(async ({ system }) => {
                let result = answer();
                const run: SystemsSeams['run'] = async (argv, options) => {
                    const command = argv.at(-1) ?? '';
                    const known = ANSWERS.find(([part]) => command.includes(part))?.[1] ?? '';
                    const isLog = command.includes('logfs');
                    const says = isLog ? (result.ok ? logPartition() : new Uint8Array()) : known;
                    if (options?.stdoutPath === undefined) return answer(String(says));
                    writeFileSync(options.stdoutPath, says);
                    return isLog ? result : answer();
                };
                const record = await systemCaptureLinux(system({ run }), { host: 'phone' });
                expect(record.facts.slice(-2)).toStrictEqual([
                    'bootloader-log-0.txt',
                    'bootloader-log-1.txt',
                ]);
                expect(record.notes.join('\n')).toContain('refused the image for recovery');
                for (const file of readdirSync(record.path)) {
                    expect(readFileSync(join(record.path, file)).includes(SERIAL)).toBe(false);
                }
                result = answer('', 'Permission denied', 1);
                const refused = await systemCaptureLinux(system({ run }), { host: 'phone' });
                expect(refused.missing.find(({ name }) => name === 'bootloader-log')?.error).toBe(
                    'Permission denied',
                );
            });
        });

        await it('is compared with its Android, and never stands in for it', async () => {
            await onLinux(async (system, _calls, { root }) => {
                await systemCaptureLinux(system, { host: 'phone' });
                expect(() => systemPortState(system, {})).toThrow(/runs Android/);
                const path = join(root, 'captures', '2026-1');
                mkdirSync(path, { mode: 0o700 });
                const chips =
                    '/sys/bus/i2c/devices/1-0038|t|own|maker,own |/sys/firmware/devicetree/base/soc/i2c@a80000/t@38';
                writeFileSync(join(path, 'chips.txt'), chips, { mode: 0o600 });
                const capture = {
                    codename: 'fajita',
                    createdAt: '1',
                    system: 'Android',
                    images: [],
                    facts: ['chips.txt'],
                };
                writeFileSync(join(path, 'capture.json'), JSON.stringify(capture), { mode: 0o600 });
                const state = systemPortState(system, {});
                expect(state.android.capture_id).toBe('2026-1');
                expect(state.items.map(({ state: one, linux }) => [one, linux?.driver])).toStrictEqual([
                    ['driven', 'rmi4_i2c'],
                ]);
                expect(state.deferred).toBe(undefined);
                expect(() => systemPortState(system, { linux: '2026-1' })).toThrow(/runs Linux/);
                // The newest capture is the one of Linux, but the files are those of Android.
                expect(systemFiles(system, { path: 'x' }).capture_id).toBe('2026-1');
            });
        });

        await it('is refused without a host, a known model or a connection', async () => {
            await onLinux(async (system, calls, _bench, answers) => {
                for (const host of ['-oProxyCommand=x', '', 'a b']) {
                    expect(await failure(systemCaptureLinux(system, { host }))).toContain('not a host');
                }
                expect(calls.length).toBe(0);
                answers.set('echo "uid=', 'uid=0\ncompatible=acme,thing qcom,sdm845');
                expect(await failure(systemCaptureLinux(system, { host: 'phone' }))).toContain('--codename');
                const named = await systemCaptureLinux(system, { host: 'phone', codename: 'thing' });
                expect([named.codename, named.root]).toStrictEqual(['thing', true]);
                answers.set('echo "uid=', 'uid=0\ncompatible=oneplus,fajita');
                expect(
                    await failure(systemCaptureLinux(system, { host: 'phone', codename: 'enchilada' })),
                ).toContain('is a fajita');
            });
            const cases: [string, boolean, string][] = [
                ['ssh: connect to host x: timed out', false, 'does not reach'],
                ['Host key verification failed.', false, '--accept-new-host-key'],
                ['Host key verification failed.', true, 'A person has to'],
            ];
            for (const [words, strictHostKey, said] of cases) {
                await onLinux(
                    async (system, calls, { root }) => {
                        const request = { host: 'phone', strictHostKey };
                        expect(await failure(systemCaptureLinux(system, request))).toContain(said);
                        expect(calls.length).toBe(1);
                        expect(
                            calls[0]?.includes(
                                `StrictHostKeyChecking=${strictHostKey ? 'yes' : 'accept-new'}`,
                            ),
                        ).toBe(true);
                        expect(existsSync(join(root, 'captures'))).toBe(false);
                    },
                    answer('', words, 255),
                );
            }
        });
    });
};

/** A recovery image of version 0 whose ramdisk is a real gzip of a cpio archive. */
function recoveryImage(fstabFlags = 'wait,formattable'): Uint8Array {
    const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
    const files = {
        'prop.default': 'ro.debuggable=0\nro.adb.secure=1\n',
        'system/etc/recovery.fstab': `/dev/block/by-name/userdata /data f2fs a ${fstabFlags}\n`,
        'TRAILER!!!': '',
    };
    const fill = (text: string): string => text.padEnd(Math.ceil(text.length / 4) * 4, '\0');
    const archive = Object.entries(files).map(([name, content]) => {
        const fields = [1, 0o100644, 0, 0, 1, 0, content.length, 0, 0, 0, 0, name.length + 1, 0];
        const head = fields.map((one) => one.toString(16).padStart(8, '0')).join('');
        return fill(`070701${head}${name}\0`) + fill(content);
    });
    const parts = [new Uint8Array(100), new Uint8Array(gzipSync(encode(archive.join(''))))];
    const image = new Uint8Array(3 * 4096);
    const view = new DataView(image.buffer);
    image.set(encode('ANDROID!'));
    view.setUint32(36, 4096, true);
    const sum = new GLib.Checksum(GLib.ChecksumType.SHA1);
    [...parts, new Uint8Array()].forEach((part, index) => {
        image.set(part, 4096 * (index + 1));
        view.setUint32([8, 16, 24][index] ?? 0, part.length, true);
        const size = new Uint8Array(4);
        new DataView(size.buffer).setUint32(0, part.length, true);
        if (part.length > 0) sum.update(part);
        sum.update(size);
    });
    image.set(
        (sum.get_string().match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16)),
        576,
    );
    return image;
}

/** What the kernel finds in the ramdisk of an image of version 0 with a kernel of one page. */
const ramdiskOf = (image: Uint8Array): string => {
    const size = new DataView(image.buffer, image.byteOffset).getUint32(16, true);
    return new TextDecoder().decode(gunzipSync(image.slice(8192, 8192 + size)));
};

/** Its installer opens its output again, as those in shell do, and shows what it was called with. */
const INSTALLER = `#!/bin/sh
echo "ui_print protocol $1, file $(basename "$3")"
echo "ui_print second line" > /proc/self/fd/$2
echo "set_progress 1.0"
exit 0
`;

function zipOf(root: string, name: string, files: Readonly<Record<string, string>>): Uint8Array {
    const directory = join(root, `zip-${name}`);
    mkdirSync(directory);
    writeFileSync(join(directory, 'files.json'), JSON.stringify(files));
    return made(
        directory,
        `python3 -I -c "import json,zipfile
a=zipfile.ZipFile('a.zip','w',zipfile.ZIP_DEFLATED)
for n,t in json.load(open('files.json')).items(): a.writestr(n,t)
a.close()"`,
    )('a.zip');
}
const UPDATE_BINARY = 'META-INF/com/google/android/update-binary';

interface Setup {
    readonly file: string;
    readonly recovery: string;
    zip(name: string, installer?: string, more?: Readonly<Record<string, string>>): string;
}
const onOpen = (work: (bench: Bench, setup: Setup) => Promise<void>) =>
    onBench(async (bench) => {
        const { root, phone } = bench;
        phone.memory = join(root, 'memory');
        const recovery = join(root, 'recovery.img');
        writeFileSync(recovery, recoveryImage());
        const start = phone.onBoot;
        phone.onBoot = () => {
            // Only the opened image gives root.
            if (ramdiskOf(phone.booted).includes('ro.debuggable=1')) phone.root = 'adb';
            return start();
        };
        const zip: Setup['zip'] = (name, installer = INSTALLER, more = {}) => {
            const path = join(root, `${name}.zip`);
            writeFileSync(path, zipOf(root, name, { [UPDATE_BINARY]: installer, ...more }));
            return path;
        };
        await work(bench, { file: zip('my'), recovery, zip });
    });

const sharedPartition = async () => {
    /** Android on a phone with `linux` on its disk: the answers come from real files, made with the usual programs. */
    const onLinuxDisk = (work: (bench: Bench, says: (change: DiskChange) => void) => Promise<void>) =>
        onBench(async (bench) => {
            const { root, phone } = bench;
            const [path, linux] = [join(root, 'sda'), join(root, 'sda35')];
            const [size, linuxSize] = [16 * GIB, 12 * GIB];
            emptyFile(path, size);
            const { script, first } = phoneTable(4096, linuxSize);
            partition(path, 4096, script);
            emptyFile(linux, linuxSize);
            runProgram(['mkfs.ext4', '-q', linux]);
            const says = ({ start = first, shared = '', superblock, minimum }: DiskChange): void => {
                const dd = (device: string, skip: number, count: number) =>
                    `dd if=/dev/block/${device} bs=4096 skip=${skip} count=${count} `;
                phone.answers.splice(
                    0,
                    phone.answers.length,
                    {
                        start: 'p=$(readlink',
                        root: true,
                        says: `device sda35\ndisk sda\nnumber 35\nstart ${start * 8}\nsize ${linuxSize / 512}\nsectors ${size / 512}\nsector 4096\n${shared}`,
                    },
                    { start: dd('sda', 0, 16), root: true, says: piece(path, 0, 65536) },
                    {
                        start: dd('sda', size / 4096 - 16, 16),
                        root: true,
                        says: piece(path, size - 65536, 65536),
                    },
                    { start: dd('sda35', 0, 1), root: true, says: superblock ?? piece(linux, 0, 4096) },
                    {
                        start: 'resize2fs -P /dev/block/sda35',
                        root: true,
                        says: minimum ?? runProgram(['resize2fs', '-P', linux]).stdout,
                    },
                );
            };
            says({});
            phone.plug('adb');
            phone.root = 'adb';
            await work(bench, says);
        });

    if (hasAllPrograms(['sfdisk', 'mkfs.ext4', 'resize2fs'])) {
        await describe('the partition for the shared folders', async () => {
            await it('is planned from the table of the phone, which stays as it is', async () => {
                await onLinuxDisk(async ({ system, phone, root, leases }) => {
                    const shown = await systemSharedPartition(system(), {});
                    expect([shown.changed, shown.plan, shown.problems.length]).toStrictEqual([
                        false,
                        undefined,
                        0,
                    ]);
                    expect(shown.partitions).toHaveLength(36);
                    const { bytes = 0, used = 0, minimum = 0, largestShared = 0 } = shown.room ?? {};
                    expect(bytes).toBe(12 * GIB);
                    expect(used > 0 && used < GIB && minimum > 0 && minimum < GIB).toBe(true);
                    expect(largestShared > 7 * GIB && largestShared < 8 * GIB).toBe(true);
                    expect(shown.notes.join(' ')).toContain('nothing was changed');

                    const { plan } = await systemSharedPartition(system(), { bytes: 5 * GIB });
                    expect([plan?.linux.bytes, plan?.shared.bytes]).toStrictEqual([7 * GIB, 5 * GIB]);
                    expect([plan?.linux.number, plan?.shared.number]).toStrictEqual([35, 36]);
                    expect(await failure(systemSharedPartition(system(), { bytes: 9 * GIB }))).toContain(
                        'at the most',
                    );
                    expect(phone.log.filter((line) => !/^(un)?root$/.test(line))).toStrictEqual([]);
                    expect(leases.includes('usb-1-2')).toBe(true);
                    expect(readdirSync(join(root, 'cache', 'work'))).toStrictEqual([]);
                });
            });

            await it('has no plan on a phone that is not made for it', async () => {
                await onLinuxDisk(async ({ system, phone }, says) => {
                    const show = (bytes?: number) => systemSharedPartition(system(), { bytes });
                    says({ shared: 'shared yes\n' });
                    const there = await show();
                    expect(there.problems.join()).toContain('already');
                    expect([there.room?.bytes, there.room?.largestShared]).toStrictEqual([
                        12 * GIB,
                        undefined,
                    ]);
                    expect(await failure(show(GIB))).toContain('already');
                    says({ superblock: new Uint8Array(4096) });
                    const encrypted = await show();
                    expect([encrypted.room, encrypted.problems.length]).toStrictEqual([undefined, 1]);
                    expect(await failure(show(GIB))).toContain('not ext4');
                    says({ minimum: "Please run 'e2fsck -f' first\n" });
                    const unsure = await show();
                    expect(unsure.room?.minimum).toBeUndefined();
                    expect(unsure.notes.join(' ')).toContain('did not say how small');
                    says({ start: 4711 });
                    expect(await failure(show())).toContain('another partition table');
                    phone.answers.splice(0, 1, { start: 'p=$(readlink', says: 'device linux\ndisk block\n' });
                    expect(await failure(show())).toContain('no partition with the name');
                    phone.root = 'none';
                    expect(await failure(show())).toContain('Rooted debugging');
                });
            });
        });
    }

    const apollon: PhoneModel = { codename: 'apollon', vendor: 'Xiaomi', name: 'Mi 10T Pro', aliases: [] };

    interface Storage {
        /** A path on the disk of the phone, such as `dev/block/sda`. */
        readonly at: (path: string) => string;
        readonly recovery: string;
        /** Everything the bench ran, one word each: the programs, and `table` for a piece of the table. */
        readonly ran: string[];
        /** Answers before the phone does. */
        early: (line: string) => ProgramResult | undefined;
        readonly ends: () => string;
        readonly table: () => ReturnType<typeof readPartitionTable>;
        /** The size of a file system. */
        readonly size: (device: string) => number;
        readonly note: () => string;
        /** The phone reads its table again. */
        readonly kernel: () => void;
        readonly plan: (request?: PartitionChangeRequest) => ReturnType<typeof systemPartitionPlan>;
        readonly run: (
            plan: Awaited<ReturnType<typeof systemPartitionPlan>>,
        ) => ReturnType<typeof systemChangePartition>;
        readonly change: (request?: PartitionChangeRequest) => ReturnType<typeof systemChangePartition>;
    }

    /** These run many real programs. A busy computer takes longer than the usual limit. */
    const SLOW = 30_000;

    /**
     * A phone whose storage is a file with a real partition table and a real ext4. Its commands run in a shell, with
     * the usual programs. A restart is a kernel that reads the table again: it cuts the file of `linux` where the
     * table says, so a file system that did not get smaller before is broken then.
     */
    const onStorage = (work: (bench: Bench, storage: Storage) => Promise<void>) =>
        onOpen(async (bench, { recovery }) => {
            const { root, phone } = bench;
            const disk = join(root, 'disk');
            const at = (path: string): string => join(disk, path);
            const put = (path: string, text: string): void => {
                mkdirSync(dirname(at(path)), { recursive: true });
                writeFileSync(at(path), text);
            };
            const [size, linuxSize] = [10 * GIB, 8 * GIB];
            const sda = at('dev/block/sda');
            mkdirSync(at('dev/block/by-name'), { recursive: true });
            mkdirSync(at('sys/class/block'), { recursive: true });
            emptyFile(sda, size);
            partition(sda, 4096, phoneTable(4096, linuxSize).script);
            emptyFile(at('dev/block/sda35'), linuxSize);
            put('files/note', 'still here');
            // Few inodes: the checks go faster.
            runProgram(['mkfs.ext4', '-q', '-i', '4194304', '-d', at('files'), at('dev/block/sda35')]);
            put('sys/devices/sda/size', String(size / 512));
            put('sys/devices/sda/queue/logical_block_size', '4096');
            symlinkSync(at('sys/devices/sda'), at('sys/class/block/sda'));
            put('sys/class/power_supply/battery/capacity', '80');
            put('proc/mounts', 'tmpfs /tmp tmpfs rw 0 0\n');
            put('proc/self/mountinfo', '20 1 0:18 / /tmp rw - tmpfs tmpfs rw\n');
            put('proc/sys/vm/drop_caches', '');
            put('bin/pidof', '#!/bin/sh\nexit 1\n');
            put(
                'bin/date',
                '#!/bin/sh\ncase "$1" in @*) echo "${1#@}" > "$0.now";; *) cat "$0.now";; esac\n',
            );
            for (const name of ['pidof', 'date']) chmodSync(at(`bin/${name}`), 0o755);

            const readEnds = (): DiskEnds => ({
                sectorSize: 4096,
                sectors: size / 4096,
                head: piece(sda, 0, 65536),
                tail: piece(sda, size - 65536, 65536),
            });
            const kernel = (): void => {
                const { partitions } = readPartitionTable(readEnds());
                for (const name of ['linux', 'shared'])
                    rmSync(at(`dev/block/by-name/${name}`), { force: true });
                for (const { number, name, first, last } of partitions) {
                    if (name !== 'linux' && name !== 'shared') continue;
                    const [device, bytes] = [`sda${number}`, (last - first + 1) * 4096];
                    const file = openSync(at(`dev/block/${device}`), 'a');
                    ftruncateSync(file, bytes);
                    closeSync(file);
                    symlinkSync(at(`dev/block/${device}`), at(`dev/block/by-name/${name}`));
                    const own = `sys/devices/sda/${device}`;
                    put(`${own}/partition`, String(number));
                    put(`${own}/start`, String(first * 8));
                    put(`${own}/size`, String(bytes / 512));
                    put(`${own}/dev`, `8:${number}`);
                    mkdirSync(at(`${own}/holders`), { recursive: true });
                    rmSync(at(`sys/class/block/${device}`), { force: true });
                    symlinkSync(at(own), at(`sys/class/block/${device}`));
                }
            };
            kernel();
            const ran: string[] = [];
            const storage: Storage = {
                at,
                kernel,
                recovery,
                ran,
                early: () => undefined,
                ends: () => sha256Of(concatBytes(readEnds().head, readEnds().tail)),
                table: () => readPartitionTable(readEnds()),
                size: (device) => readExt4(piece(at(`dev/block/${device}`), 0, 4096))?.bytes ?? 0,
                note: () => runProgram(['debugfs', '-R', 'cat /note', at('dev/block/sda35')]).stdout,
                plan: (request = {}) => systemPartitionPlan(bench.system(models), { recovery, ...request }),
                run: (plan) =>
                    systemChangePartition(bench.system(models), plan, {
                        confirm: partitionConfirmation(plan),
                    }),
                change: async (request) => storage.run(await storage.plan(request)),
            };
            const models = { models: [apollon, fajita] };
            phone.codename = 'apollon';
            phone.adbSays = (line, output) => {
                const early = storage.early(line);
                if (early !== undefined) return early;
                const [, verb, command = ''] = /^(shell|exec-out|push) ([^]*)$/.exec(line) ?? [];
                if (
                    !/\/dev\/block\/|\/sys\/class|\/proc\/|\/tmp\/phone-bench|^pidof|^date|^for p/.test(
                        command,
                    )
                ) {
                    return undefined;
                }
                const step = /(?:^|")(e2fsck|resize2fs|mke2fs) /.exec(command)?.[1];
                if (step !== undefined && !command.includes(' -P ')) ran.push(step);
                if (command.startsWith('dd if=/tmp')) ran.push('table');
                // First: the disk itself lies in a directory of that name.
                const real = `PATH=${disk}/bin:$PATH; ${command
                    .replaceAll('/tmp/phone-bench', phone.memory)
                    .replaceAll('/dev/block/', `${disk}/dev/block/`)
                    .replaceAll('/sys/class/', `${disk}/sys/class/`)
                    .replaceAll('/proc/', `${disk}/proc/`)
                    .replaceAll('[ -b ', '[ -e ')}`;
                if (verb === 'push') {
                    const [from = '', to = ''] = command.split(' ');
                    copyFileSync(from, to.replace('/tmp/phone-bench', phone.memory));
                    return answer('1 file pushed');
                }
                return runProgram(['sh', '-c', real], {
                    ...(output !== undefined && { stdoutPath: output }),
                });
            };
            const boot = phone.onBoot;
            phone.onBoot = () => {
                ran.push('restart');
                kernel();
                return boot();
            };
            phone.plug('adb');
            phone.root = 'adb';
            await work(bench, storage);
        });

    if (hasAllPrograms(['sfdisk', 'mkfs.ext4', 'e2fsck', 'resize2fs', 'debugfs', 'setsid'])) {
        await describe(
            'the partition "shared"',
            async () => {
                const make = { bytes: 2 * GIB };

                await it(
                    'is made behind a smaller Linux, whose files stay',
                    async () => {
                        await onStorage(async ({ root, phone }, { change, ran, table, size, note }) => {
                            const record = await change(make);
                            expect(
                                record.partitions.map(({ name, bytes }) => [name, bytes / GIB]),
                            ).toStrictEqual([
                                ['linux', 6],
                                ['shared', 2],
                            ]);
                            const [linux, shared] = ['linux', 'shared'].map((name) =>
                                partitionNamed(table(), name),
                            );
                            expect([linux?.number, shared?.number]).toStrictEqual([35, 36]);
                            expect(shared?.first).toBe((linux?.last ?? 0) + 1);
                            expect([size('sda35'), size('sda36')]).toStrictEqual([6 * GIB, 2 * GIB]);
                            expect(note()).toBe('still here');
                            // The table says that Linux is smaller only after it is.
                            expect(ran).toStrictEqual([
                                'restart',
                                'e2fsck',
                                'resize2fs',
                                'e2fsck',
                                ...Array.from({ length: 4 }, () => 'table'),
                                'restart',
                                'mke2fs',
                            ]);
                            expect(phone.log.at(-1)).toBe('reboot');
                            expect(readdirSync(record.saved_table ?? '').sort()).toStrictEqual([
                                'new-head.img',
                                'new-tail.img',
                                'old-head.img',
                                'old-tail.img',
                                'table.json',
                            ]);
                            expect(readdirSync(join(root, 'cache', 'work'))).toStrictEqual([]);
                            expect(existsSync(phone.memory)).toBe(false);
                        });
                    },
                    SLOW,
                );

                await it(
                    'goes away again, and leaves the table and Linux as they were',
                    async () => {
                        await onStorage(
                            async (
                                { phone, system },
                                { at, kernel, plan, change, ran, ends, size, note },
                            ) => {
                                const before = ends();
                                // It names no recovery image, and the bench of the test has none.
                                const back = () => systemPartitionWayBack(system({ models: [apollon] }), {});
                                expect(await failure(plan())).toContain('nothing to take back');
                                expect(await failure(back())).toContain('nothing to take back');
                                // A phone where a person made it by hand: the bench has no record of that.
                                const sda = at('dev/block/sda');
                                runProgram(['resize2fs', at('dev/block/sda35'), '6G']);
                                const dump = runProgram([
                                    'sfdisk',
                                    '--sector-size',
                                    '4096',
                                    '--dump',
                                    sda,
                                ]).stdout;
                                const [half, whole] = [(6 * GIB) / 4096, (8 * GIB) / 4096];
                                const first = Number(/start=\s*(\d+).*name="linux"/.exec(dump)?.[1]);
                                const linux =
                                    dump.split('\n').find((row) => row.includes('name="linux"')) ?? '';
                                const shared = `${sda}36 : start=${first + half}, size=${whole - half}, type=${LINUX_TYPE}, name="shared"`;
                                partition(
                                    sda,
                                    4096,
                                    dump.replace(
                                        linux,
                                        `${linux.replace(/size=\s*\d+/, `size=${half}`)}\n${shared}`,
                                    ),
                                );
                                kernel();
                                expect(ends() === before).toBe(false);
                                expect(await failure(plan(make))).toContain('already');

                                const made = ends();
                                writeFileSync(at('sys/class/power_supply/battery/capacity'), '20');
                                const shown = await back();
                                expect([shown.linux.bytes, shown.linuxNow.bytes]).toStrictEqual([
                                    8 * GIB,
                                    6 * GIB,
                                ]);
                                expect([shown.shared?.bytes, shown.brokeOff]).toStrictEqual([2 * GIB, false]);
                                expect(shown.consequences.join(' ')).toContain('ARE LOST');
                                expect(shown.notes.join(' ')).toContain('nothing was changed');
                                expect([ends(), ran]).toStrictEqual([made, []]);
                                expect(phone.log.filter((line) => !/^(un)?root$/.test(line))).toStrictEqual(
                                    [],
                                );
                                writeFileSync(at('sys/class/power_supply/battery/capacity'), '80');

                                const undone = await change();
                                expect(
                                    undone.partitions.map(({ name, bytes }) => [name, bytes / GIB]),
                                ).toStrictEqual([['linux', 8]]);
                                expect(ends()).toBe(before);
                                expect([size('sda35'), note()]).toStrictEqual([8 * GIB, 'still here']);
                                expect(ran.filter((step) => step !== 'table')).toStrictEqual([
                                    'restart',
                                    'restart',
                                    'e2fsck',
                                    'resize2fs',
                                    'e2fsck',
                                ]);
                            },
                        );
                    },
                    SLOW,
                );

                await it(
                    'is not touched when the phone changed since the question',
                    async () => {
                        await onStorage(async ({ system }, { at, plan, ran, ends }) => {
                            const agreed = await plan(make);
                            const confirm = partitionConfirmation(agreed);
                            const run = () =>
                                systemChangePartition(system({ models: [apollon] }), agreed, { confirm });
                            expect(
                                await failure(systemChangePartition(system(), agreed, { confirm: 'yes' })),
                            ).toContain('MAKE SHARED');
                            runProgram([
                                'sfdisk',
                                '--sector-size',
                                '4096',
                                '--part-label',
                                at('dev/block/sda'),
                                '3',
                                'x',
                            ]);
                            const changed = ends();
                            expect(await failure(run())).toContain('another one than before');
                            expect([ends(), ran]).toStrictEqual([changed, ['restart']]);
                        });
                    },
                    SLOW,
                );

                await it(
                    'is not touched while something uses Linux',
                    async () => {
                        await onStorage(async (_bench, storage) => {
                            const { at, change, ran, ends } = storage;
                            const before = ends();
                            const uses: [string, string, string][] = [
                                [
                                    'proc/self/mountinfo',
                                    '30 1 8:35 / /linux rw - ext4 /dev/root rw\n',
                                    'uses the',
                                ],
                                [
                                    'proc/mounts',
                                    `${at('dev/block/by-name/linux')} /x ext4 rw 0 0\n`,
                                    'uses the',
                                ],
                                ['sys/devices/sda/sda35/holders/dm-3', '', 'uses the'],
                                ['bin/pidof', '#!/bin/sh\necho 4711\n', 'earlier run'],
                            ];
                            for (const [path, text, reason] of uses) {
                                const old = existsSync(at(path)) ? readFileSync(at(path), 'utf8') : undefined;
                                writeFileSync(at(path), text);
                                expect(await failure(change(make))).toContain(reason);
                                if (old === undefined) rmSync(at(path));
                                else writeFileSync(at(path), old);
                            }
                            storage.early = (line) =>
                                line.includes('command -v') ? answer('missing setsid\nlooked\n') : undefined;
                            expect(await failure(change(make))).toContain('has no setsid');
                            expect(ran.filter((step) => step !== 'restart')).toStrictEqual([]);
                            expect(ends()).toBe(before);
                        });
                    },
                    SLOW,
                );

                await it(
                    'is refused before the question where it cannot work',
                    async () => {
                        await onStorage(async ({ phone, system }, { at, plan, recovery }) => {
                            const battery = at('sys/class/power_supply/battery/capacity');
                            writeFileSync(battery, '49');
                            expect(await failure(plan(make))).toContain('49 %');
                            writeFileSync(battery, 'none');
                            expect(await failure(plan(make))).toContain('how full');
                            writeFileSync(battery, '50');
                            expect(await failure(plan({ bytes: 7 * GIB }))).toContain('at the most');
                            phone.codename = 'fajita';
                            expect(
                                await failure(systemPartitionPlan(system(), { ...make, recovery })),
                            ).toContain('nobody has made');
                            expect(phone.log.filter((line) => !/^(un)?root$/.test(line))).toStrictEqual([]);
                        });
                    },
                    SLOW,
                );

                await it(
                    'leaves the table alone when the file system has a fault',
                    async () => {
                        await onStorage(async ({ phone }, { at, change, ran, ends }) => {
                            const before = ends();
                            writeFileSync(
                                at('bin/e2fsck'),
                                '#!/bin/sh\necho "UNEXPECTED INCONSISTENCY"\nexit 4\n',
                                {
                                    mode: 0o755,
                                },
                            );
                            const said = await failure(change(make));
                            for (const part of [
                                'e2fsck ended with status 4',
                                'UNEXPECTED',
                                'table is as it was',
                            ]) {
                                expect(said).toContain(part);
                            }
                            expect([ends(), ran]).toStrictEqual([before, ['restart', 'e2fsck']]);
                            expect(phone.link).toBe('recovery');
                        });
                    },
                    SLOW,
                );

                await it(
                    'gets the old table back when the new one does not arrive',
                    async () => {
                        await onStorage(async (_bench, storage) => {
                            const { change, ends, size } = storage;
                            const before = ends();
                            // Everything for the start of the disk gets lost.
                            storage.early = (line) =>
                                /^shell dd if=\/tmp.* seek=[0-9] /.test(line) ? answer() : undefined;
                            const said = await failure(change(make));
                            expect(said).toContain('put the old partition table back');
                            expect(said.includes('DO NOT RESTART')).toBe(false);
                            expect(ends()).toBe(before);
                            // Linux is smaller already; the way back gives it its room.
                            expect(size('sda35')).toBe(6 * GIB);
                            storage.early = () => undefined;
                            await change();
                            expect([size('sda35'), ends()]).toStrictEqual([8 * GIB, before]);
                        });
                    },
                    SLOW,
                );

                await it(
                    'writes no header over entries that did not arrive',
                    async () => {
                        await onStorage(async (_bench, storage) => {
                            const seeks: string[] = [];
                            storage.early = (line) => {
                                const seek = /^shell dd if=\/tmp.* seek=(\d+) /.exec(line)?.[1];
                                if (seek === undefined) return undefined;
                                seeks.push(seek);
                                return seeks.length === 1 ? answer('', 'dd: I/O error', 1) : undefined;
                            };
                            await storage.change(make);
                            // The entries twice, then their header, then the other copy.
                            expect(seeks.length).toBe(5);
                            expect(seeks[1]).toBe(seeks[0]);
                            expect(new Set(seeks).size).toBe(4);
                        });
                    },
                    SLOW,
                );

                await it(
                    'has a way back after a change that broke off between the two copies',
                    async () => {
                        await onStorage(async ({ system }, storage) => {
                            const { change, plan, run, ends, size, note, table } = storage;
                            const before = ends();
                            let written = 0;
                            storage.early = (line) => {
                                if (!line.startsWith('shell dd if=/tmp')) return undefined;
                                written += 1;
                                return written > 2 ? answer('', 'error: closed', 1) : undefined;
                            };
                            const backend = system({ models: [apollon] });
                            // Nothing is saved yet, so it does not even ask the phone.
                            expect(await backend.brokenPartition('apollon', 'no-port')).toBeUndefined();
                            const failed = await change(make).catch((error: unknown) => error);
                            if (!(failed instanceof PartitionChangeFailed)) throw failed;
                            expect([failed.state, existsSync(failed.saved ?? '')]).toStrictEqual([
                                'broken',
                                true,
                            ]);
                            expect(failed.reason.includes('RESTART')).toBe(false);
                            const said = failed.message;
                            expect(said).toContain('DO NOT RESTART');
                            expect(said).toContain('--undo');
                            expect(said.includes('as it was')).toBe(false);
                            expect(await failure((async () => table())())).toContain('copies');

                            storage.early = () => undefined;
                            const back = await plan();
                            expect([back.brokeOff, back.change]).toStrictEqual([true, 'undo']);
                            const shown = await systemPartitionWayBack(system({ models: [apollon] }), {});
                            expect([shown.brokeOff, shown.linux.bytes]).toStrictEqual([true, 8 * GIB]);
                            expect(shown.consequences.join(' ')).toContain('broke off');
                            expect(questionText(partitionQuestion(back))).toContain('broke off');
                            await run(back);
                            expect([ends(), size('sda35'), note()]).toStrictEqual([
                                before,
                                8 * GIB,
                                'still here',
                            ]);
                        });
                    },
                    SLOW,
                );

                await it(
                    'is known as broken while the phone still sees it',
                    async () => {
                        await onStorage(async ({ system, phone }, storage) => {
                            const { at, change, run, plan, size } = storage;
                            await change(make);
                            phone.plug('adb');
                            phone.root = 'adb';
                            const backend = system({ models: [apollon] });
                            // The table is whole, though there is a saved one.
                            expect(await backend.brokenPartition('apollon', '1-2')).toBeUndefined();
                            let written = 0;
                            storage.early = (line) => {
                                if (!line.startsWith('shell dd if=/tmp')) return undefined;
                                written += 1;
                                return written > 2 ? answer('', 'error: closed', 1) : undefined;
                            };
                            expect(await failure(change())).toContain('DO NOT RESTART');
                            storage.early = () => undefined;
                            expect(existsSync(at('dev/block/by-name/shared'))).toBe(true);
                            const back = await backend.brokenPartition('apollon', '1-2');
                            expect([back?.brokeOff, back?.linux.bytes]).toStrictEqual([true, 8 * GIB]);
                            await run(await plan());
                            expect(size('sda35')).toBe(8 * GIB);
                            phone.plug('adb');
                            phone.root = 'adb';
                            expect(await backend.brokenPartition('apollon', '1-2')).toBeUndefined();
                        });
                    },
                    SLOW,
                );

                await it(
                    'does not mind a cable that is gone for a moment',
                    async () => {
                        await onStorage(async (_bench, storage) => {
                            let asked = 0;
                            storage.early = (line) => {
                                if (!line.includes('/status 2>')) return undefined;
                                asked += 1;
                                return asked < 40 ? answer('', 'adb: device offline', 1) : undefined;
                            };
                            await storage.change(make);
                            expect(storage.size('sda36')).toBe(2 * GIB);
                        });
                    },
                    SLOW,
                );

                await it(
                    'is one question, and a job that makes the same table',
                    async () => {
                        await onStorage(async ({ root, system }, { plan, table }) => {
                            const agreed = await plan(make);
                            const text = questionText(partitionQuestion(agreed));
                            for (const part of [
                                'from 8.0 GiB to 6.0 GiB',
                                'NOT ENCRYPTED',
                                'LINUX CAN BE LOST',
                                'port 1-2',
                            ]) {
                                expect(text).toContain(part);
                            }
                            const confirm = partitionConfirmation(agreed);
                            expect(partitionConfirmation(await plan(make)) === confirm).toBe(false);
                            const jobs = join(root, 'jobs');
                            expect(
                                await failure((async () => startPartitionChange(agreed, 'yes', jobs))()),
                            ).toContain('MAKE SHARED');
                            const { job } = startPartitionChange(agreed, confirm, jobs, () => 1);
                            const done = await finishJob(join(jobs, job), (spec) =>
                                sharedPartitionWorker(spec, system({ models: [apollon] }), () => undefined),
                            );
                            expect(done.state).toBe('done');
                            expect(partitionNamed(table(), 'shared')?.guid).toBe(agreed.guid.toUpperCase());
                        });
                    },
                    SLOW,
                );
            },
            10 * SLOW,
        );
    }
};

const openedRecoveries = async () => {
    const install = async (
        { system }: Bench,
        request: Parameters<typeof systemZipPlan>[1],
        lines: string[] = [],
    ) => {
        const plan = await systemZipPlan(system(), request);
        const confirm = packageConfirmation(plan);
        return systemZip(system(), plan, { confirm }, (line) => void lines.push(line));
    };

    await describe('a zip in an opened recovery', async () => {
        await it('is installed from Android with nobody at the phone', async () => {
            await onOpen(async (bench, { file, recovery }) => {
                const { phone, root, leases } = bench;
                phone.plug('adb');
                const lines: string[] = [];
                const record = await install(bench, { file, recovery }, lines);
                expect(record.lines).toStrictEqual(['protocol 3, file package.zip', 'second line']);
                expect(phone.log).toStrictEqual([
                    'reboot bootloader',
                    'boot open-recovery.img',
                    'root',
                    'push',
                    'unroot',
                    'reboot',
                ]);
                expect(ramdiskOf(phone.booted)).toContain(`${ADB_KEY}\n`);
                expect(leases).toStrictEqual(['fajita', 'usb-1-2']);
                expect(lines.length).toBe(4);
                expect(record.notes[0]).toContain('nothing vouched');
                expect(existsSync(phone.memory)).toBe(false);
                expect(readdirSync(join(root, 'cache', 'work'))).toStrictEqual([]);
                expect(JSON.stringify([record, lines]).includes(SERIAL)).toBe(false);
            });
        });

        await it('takes the recovery that is open already for the next file', async () => {
            await onOpen(async (bench, { file, recovery, zip }) => {
                const { phone } = bench;
                const first = await install(bench, { file, recovery, stay: true });
                expect(first.notes.at(-1)).toContain('stays open');
                expect([phone.link, phone.log.includes('reboot')]).toStrictEqual(['recovery', false]);
                await install(bench, { file: zip('second'), recovery });
                expect(phone.log.filter((line) => line.startsWith('boot '))).toHaveLength(1);
                expect(phone.log.filter((line) => line === 'push')).toHaveLength(2);
                expect(phone.log.at(-1)).toBe('reboot');
            });
        });

        await it('finds the recovery in the newest capture of the phone', async () => {
            await onOpen(async (bench, { file, recovery }) => {
                const path = join(bench.root, 'captures', '2026-1');
                mkdirSync(path, { recursive: true, mode: 0o700 });
                const images = [{ partition: 'recovery', kind: 'start', bytes: 1, sha256: '' }];
                const capture = { codename: 'fajita', createdAt: '1', system: '', images, facts: ['a'] };
                writeFileSync(join(path, 'capture.json'), JSON.stringify(capture), { mode: 0o600 });
                expect(await failure(install(bench, { file }))).toContain('has no recovery');
                writeFileSync(join(path, 'recovery.img'), readFileSync(recovery));
                expect((await install(bench, { file })).lines).toHaveLength(2);
            });
        });

        await it('leaves the fastboot of a recovery first, which starts no image', async () => {
            await onOpen(async (bench, { file, recovery }) => {
                const { phone } = bench;
                phone.vars['is-userspace'] = 'yes';
                phone.onReboot = (to) => {
                    delete phone.vars['is-userspace'];
                    return to === 'bootloader' ? 'fastboot' : to === 'recovery' ? 'recovery' : 'usb';
                };
                await install(bench, { file, recovery });
                expect(phone.log.slice(0, 2)).toStrictEqual(['reboot bootloader', 'boot open-recovery.img']);
            });
        });

        await it('is one question that names what is erased and that nothing vouches for it', async () => {
            await onOpen(async ({ system, phone }, { file, recovery, zip }) => {
                const ask = async (request: Parameters<typeof systemZipPlan>[1]) =>
                    questionText(packageQuestion(await systemZipPlan(system(), request)));
                const plain = await ask({ file, recovery });
                expect(plain).toContain('NOTHING VOUCHES');
                expect(plain).toContain('no promise');
                const sha256 = sha256Of(new Uint8Array(readFileSync(file)));
                expect((await ask({ file, recovery, sha256 })).includes('NOTHING VOUCHES')).toBe(false);
                const erasing = zip('erasing', INSTALLER, {
                    'META-INF/com/google/android/updater-script': 'ui_print("It ERASES the data");',
                });
                expect(await ask({ file: erasing, recovery })).toContain('ui_print("It ERASES the data");');
                const plan = await systemZipPlan(system(), { file, recovery });
                expect(await failure(systemZip(system(), plan, {}))).toContain('RUN ');
                // A yes for a checked file is none for the same file unchecked.
                const checked = await systemZipPlan(system(), { file, recovery, sha256 });
                expect(packageConfirmation(checked) === packageConfirmation(plan)).toBe(false);
                // The whole checksums: a job has nothing else to compare its files with.
                expect(packageConfirmation(plan)).toContain(`RUN ${sha256} UNCHECKED IN `);
                expect(packageConfirmation(plan)).toContain(`IN ${plan.recoverySha256} ON `);
                expect(phone.log).toStrictEqual([]);
            });
        });

        await it('is refused before the question when it cannot work', async () => {
            await onOpen(async (bench, { file, recovery, zip }) => {
                const { phone, root } = bench;
                const refused = (request: object) => failure(install(bench, { file, recovery, ...request }));
                expect(await refused({ sha256: 'a'.repeat(64) })).toContain('checksum');
                expect(await refused({ sha256: 'abc' })).toContain('64 characters');
                expect(await refused({ file: join(root, 'none.zip') })).toContain('no file');
                const bare = join(root, 'bare.zip');
                writeFileSync(bare, zipOf(root, 'bare', { 'payload.bin': 'x' }));
                expect(await refused({ file: bare })).toContain('no installer');
                const script = 'META-INF/com/google/android/updater-script';
                const twice = zip('twice', INSTALLER, { [script]: 'a', [script.replace(/t$/, 'X')]: 'b' });
                const bytes = readFileSync(twice).toString('latin1').replaceAll('scripX', 'script');
                writeFileSync(twice, Buffer.from(bytes, 'latin1'));
                expect(await refused({ file: twice })).toContain('two installers');
                const closed = join(root, 'closed.img');
                writeFileSync(closed, new Uint8Array(8192));
                expect(await refused({ recovery: closed })).toContain('no boot image');
                phone.vars['battery-soc-ok'] = 'no';
                expect(await refused({})).toContain('battery');
                phone.vars = { unlocked: 'no' };
                expect(await refused({ file: zip('other') })).toContain('is locked');
                expect(phone.log).toStrictEqual([]);
            });
        });

        await it('that fails leaves the phone in its recovery and says why', async () => {
            await onOpen(async (bench, { recovery, zip }) => {
                const said = async (name: string, installer: string): Promise<string> =>
                    failure(install(bench, { file: zip(name, installer), recovery }));
                const seven = await said(
                    'seven',
                    `#!/bin/sh\necho "ui_print no space on ${SERIAL}"\nexit 7\n`,
                );
                expect(seven).toContain('status 7');
                expect(seven).toContain('no space on <removed>');
                const steering = await said(
                    'steering',
                    '#!/bin/sh\nprintf "bad \\033[2Jnews\\n" >&2\nexit 1\n',
                );
                expect(steering).toContain('bad  [2Jnews');
                expect(await said('killed', '#!/bin/sh\nkill -9 $PPID\n')).toContain(
                    'did not come to its end',
                );
                expect([bench.phone.link, bench.phone.log.includes('reboot')]).toStrictEqual([
                    'recovery',
                    false,
                ]);
            });
        });

        await it('does not run when the file changed, the memory is short or there is no root', async () => {
            await onOpen(async (bench, { file, recovery, zip }) => {
                const plan = await systemZipPlan(bench.system(), { file, recovery });
                writeFileSync(file, readFileSync(zip('changed', '#!/bin/sh\nexit 0\n')));
                const confirm = packageConfirmation(plan);
                expect(await failure(systemZip(bench.system(), plan, { confirm }))).toContain(
                    'nothing was run',
                );
                bench.phone.freeMemory = 1000;
                expect(await failure(install(bench, { file, recovery }))).toContain('memory');
            });
            for (const [boot, reason] of [
                ['recovery', 'no root'],
                ['fastboot', 'into its bootloader'],
            ] as const) {
                await onOpen(async (bench, { file, recovery }) => {
                    const { phone } = bench;
                    phone.onBoot = () => {
                        phone.unplug();
                        phone.after(8, () => phone.plug(boot));
                        return answer();
                    };
                    expect(await failure(install(bench, { file, recovery }))).toContain(reason);
                    expect(phone.log.includes('push')).toBe(false);
                });
            }
        });

        await it('runs as a job that checks the files again', async () => {
            await onOpen(async ({ root, system }, { file, recovery }) => {
                const jobs = join(root, 'jobs');
                const plan = await systemZipPlan(system(), { file, recovery });
                expect(await failure((async () => startSystemZip(plan, 'yes', jobs))())).toContain('RUN ');
                const { job } = startSystemZip(plan, packageConfirmation(plan), jobs, () => 1);
                const work = (spec: JobSpec) => zipWorker(spec, system(), () => undefined);
                const done = await finishJob(join(jobs, job), work);
                expect(done.state).toBe('done');
                writeFileSync(file, readFileSync(recovery));
                expect((await finishJob(join(jobs, job), work)).state).toBe('failed');
            });
        });
    });

    /** A phone with two systems. Its programs `mount` and `umount` lay a link where a real one mounts. */
    const onShared = (
        work: (bench: Bench, setup: Setup & { readonly disk: string; readonly rom: string }) => Promise<void>,
    ) =>
        onOpen(async (bench, setup) => {
            const { root, phone } = bench;
            const disk = join(root, 'disk');
            phone.disk = disk;
            for (const name of ['bin', 'mnt', 'shared', 'system/system/etc/init', 'system/system/addon.d']) {
                mkdirSync(join(disk, name), { recursive: true });
            }
            const programs = {
                mount: 'for last; do from=$to; to=$last; done\nrmdir "$to" && ln -s "$from" "$to"',
                umount: 'rm "$1" && mkdir "$1"',
                mountpoint: '[ -L "$2" ]',
                chown: `echo "chown $*" >> ${disk}/log`,
                chcon: `echo "chcon $*" >> ${disk}/log`,
            };
            for (const [name, text] of Object.entries(programs)) {
                writeFileSync(join(disk, 'bin', name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
            }
            writeFileSync(join(disk, 'filesystems'), 'nodev\tsdcardfs\n\text4\n');
            const vbmeta = new Uint8Array(4096);
            vbmeta.set(new TextEncoder().encode('AVB0'));
            vbmeta[123] = 3;
            writeFileSync(join(disk, 'vbmeta'), vbmeta);
            writeFileSync(join(disk, 'system/system/build.prop'), 'ro.system.build.type=userdebug\n');
            // It does what the script for the real updater says: map_partition, unpack, run.
            const updater = `#!/bin/sh
# map_partition
mkdir ${disk}/tmp
unzip -p "$3" META-INF/com/google/android/updater-script | sed -n 's/^package_extract_file("\\(.*\\)", "\\/tmp\\/\\(.*\\)");$/\\1 \\2/p' | while read -r from to; do
    unzip -p "$3" "$from" > ${disk}/tmp/$to
done
sed -i 's|/tmp/|${disk}/tmp/|g; s|/mnt/|${disk}/mnt/|g' ${disk}/tmp/*install.sh
PATH=${disk}/bin:$PATH sh ${disk}/tmp/phone-bench-shared-install.sh ${disk}/system
code=$?
rm -r ${disk}/tmp
exit $code
`;
            await work(bench, { ...setup, disk, rom: setup.zip('lineage', updater) });
        });

    const share = async (
        { system }: Bench,
        request: Parameters<typeof systemSharedFoldersPlan>[1],
        lines: string[] = [],
    ) => {
        const plan = await systemSharedFoldersPlan(system(), request);
        const confirm = sharedFoldersConfirmation(plan);
        return systemShareFolders(system(), plan, { confirm }, (line) => void lines.push(line));
    };
    const folders = DEFAULT_SHARED_FOLDERS;

    await describe('root on a phone', async () => {
        const show = async (says: (line: string, times: number) => ProgramResult | undefined) => {
            const asked = new Map<string, number>();
            let error = '';
            await onShared(async ({ system, phone }) => {
                phone.plug('adb');
                phone.root = 'adb';
                phone.adbSays = (line) => {
                    const times = (asked.get(line) ?? 0) + 1;
                    asked.set(line, times);
                    return says(line, times);
                };
                error = await failure(systemSharedFolders(system(), {}));
            });
            return { error, asked: (line: string): number => asked.get(line) ?? 0 };
        };
        const away = (text: string) => answer('', text, 1);

        await it('is asked for again while the phone is away for a moment', async () => {
            for (const text of [
                "adb: device 'x' not found",
                'adb: device offline',
                'error: closed',
                'adb: no devices/emulators found',
            ]) {
                const short = await show((line, times) =>
                    (line === 'shell id -u' || line === 'root') && times < 4 ? away(text) : undefined,
                );
                expect([short.error, short.asked('root')]).toStrictEqual(['', 4]);
            }
            const silent = await show((line, times) =>
                line === 'shell id -u' && times < 3 ? answer('', '', times === 1 ? -1 : 0) : undefined,
            );
            expect(silent.error).toBe('');
        });

        await it('is given up at once after a refusal, and in the end without an answer', async () => {
            for (const text of [
                'adbd cannot run as root in production builds\n',
                'ADB Root access is disabled by system setting - enable in Settings -> System -> Developer options\n',
            ]) {
                const refused = await show((line) => (line === 'root' ? answer(text) : undefined));
                expect(refused.error).toContain('Rooted debugging');
                expect([refused.asked('root'), refused.asked('shell id -u')]).toStrictEqual([1, 1]);
            }
            const gone = await show((line) =>
                line.startsWith('shell id') ? away('error: closed') : undefined,
            );
            expect(gone.error).toContain('does not answer');
            expect(gone.asked('shell id -u') > 10 && gone.asked('shell id -u') < 100).toBe(true);
            const never = await show((line) => (line === 'root' ? away('error: closed') : undefined));
            expect(never.error).toContain('Rooted debugging');
        });
    });

    await describe('the folders two systems share', async () => {
        await it('are chosen in the opened recovery, with the Android side', async () => {
            await onShared(async (bench, { disk, rom, recovery }) => {
                const { phone, root, leases } = bench;
                phone.plug('adb');
                const lines: string[] = [];
                const record = await share(bench, { folders, rom, recovery }, lines);
                expect(record.folders).toStrictEqual(['pictures', 'videos', 'music', 'downloads']);
                expect([record.changed, record.android]).toStrictEqual([true, 'current']);
                expect(readFileSync(join(disk, 'shared', 'shared-folders'), 'utf8')).toBe(
                    'pictures\nvideos\nmusic\ndownloads\n',
                );
                for (const { path, text, mode } of ANDROID_FILES) {
                    const file = join(disk, 'system/system', path);
                    expect(readFileSync(file, 'utf8')).toBe(text);
                    expect((statSync(file).mode & 0o777).toString(8)).toBe(mode);
                }
                expect(readdirSync(join(disk, 'system/system/etc/init')).sort()).toStrictEqual([
                    'dual-boot.rc',
                    'shared-folders.rc',
                ]);
                const log = readFileSync(join(disk, 'log'), 'utf8');
                expect(log).toContain('chcon u:object_r:system_file:s0');
                expect(log).toContain('chown 1023:1023');
                // Nothing stays mounted, and nothing stays on this computer.
                expect(readdirSync(join(disk, 'mnt'))).toStrictEqual(['phone-bench-system']);
                expect(readdirSync(join(disk, 'mnt', 'phone-bench-system'))).toStrictEqual([]);
                expect(readdirSync(join(root, 'cache', 'work'))).toStrictEqual([]);
                expect(phone.log).toStrictEqual([
                    'reboot bootloader',
                    'boot open-recovery.img',
                    'root',
                    'push',
                    'unroot',
                    'reboot',
                ]);
                expect(leases).toStrictEqual(['fajita', 'usb-1-2']);
                expect(lines).toHaveLength(4);
            });
        });

        await it('change alone when there is no zip', async () => {
            await onShared(async (bench, { disk, recovery }) => {
                writeFileSync(join(disk, 'shared', 'shared-folders'), 'music\n');
                const record = await share(bench, { folders: ['documents'], recovery });
                expect([record.folders, record.android]).toStrictEqual([['documents'], 'unknown']);
                expect(record.notes.join()).toContain('Only the choice');
                expect(bench.phone.log.includes('push')).toBe(false);
                expect(readdirSync(join(disk, 'system/system/etc'))).toStrictEqual(['init']);
                bench.phone.plug('fastboot');
                expect((await share(bench, { folders: [], recovery })).folders).toStrictEqual([]);
                expect(readFileSync(join(disk, 'shared', 'shared-folders'), 'utf8')).toBe('');
            });
        });

        await it('are shown from the running Android without a change', async () => {
            await onShared(async (bench, { disk, rom, recovery }) => {
                const { phone, system } = bench;
                const show = () => systemSharedFolders(system(), {});
                phone.plug('adb');
                phone.root = 'adb';
                writeFileSync(join(disk, 'shared', 'shared-folders'), 'videos\nsomething\npictures\n');
                const first = await show();
                expect([first.partition, first.folders, first.android, first.problems]).toStrictEqual([
                    true,
                    ['pictures', 'videos'],
                    'none',
                    [],
                ]);
                expect(readdirSync(join(disk, 'mnt'))).toStrictEqual([]);
                await share(bench, { folders, rom, recovery });
                phone.plug('adb');
                expect((await show()).android).toBe('current');
                writeFileSync(join(disk, 'system/system/etc/dual-boot.sh'), 'older');
                expect((await show()).android).toBe('other');
                rmSync(join(disk, 'shared'), { recursive: true });
                writeFileSync(join(disk, 'filesystems'), '\text4\n');
                writeFileSync(join(disk, 'vbmeta'), new Uint8Array(4096));
                const bare = await show();
                expect([bare.partition, bare.folders, bare.problems.length]).toStrictEqual([false, [], 3]);
                phone.root = 'none';
                expect(await failure(show())).toContain('Rooted debugging');
            });
        });

        await it('stay as they are when the phone is not made for it', async () => {
            const cases: [string, (disk: string) => void][] = [
                ['no partition', (disk) => rmSync(join(disk, 'shared'), { recursive: true })],
                ['sdcardfs', (disk) => writeFileSync(join(disk, 'filesystems'), '\text4\n')],
                ['vbmeta', (disk) => writeFileSync(join(disk, 'vbmeta'), 'AVB0'.padEnd(4096, '\0'))],
                ['cannot mount', (disk) => writeFileSync(join(disk, 'bin/mount'), '#!/bin/sh\nexit 32\n')],
                [
                    'no userdebug',
                    (disk) => writeFileSync(join(disk, 'system/system/build.prop'), 'ro.build.type=user\n'),
                ],
                [
                    'not installed',
                    // The last file does not fit any more.
                    (disk) =>
                        writeFileSync(
                            join(disk, 'bin/cp'),
                            '#!/bin/sh\ncase $2 in *addon*) exit 1 ;; esac\nexec /usr/bin/cp "$@"\n',
                            { mode: 0o755 },
                        ),
                ],
            ];
            for (const [reason, change] of cases) {
                await onShared(async (bench, { disk, rom, recovery }) => {
                    change(disk);
                    const said = await failure(share(bench, { folders, rom, recovery }));
                    if (reason !== 'not installed') expect(said).toContain(reason);
                    else expect(said).toContain('status 1');
                    expect(existsSync(join(disk, 'shared', 'shared-folders'))).toBe(false);
                    expect(readdirSync(join(disk, 'system/system/etc/init'))).toStrictEqual([]);
                    expect(readdirSync(join(disk, 'system/system/addon.d'))).toStrictEqual([]);
                });
            }
        });

        await it('take the recovery out of the zip when it holds one', async () => {
            await onShared(async (bench, { rom, recovery }) => {
                const read = async (start: number, end: number) =>
                    new Uint8Array(readFileSync(rom)).slice(start, end + 1);
                const { size } = statSync(rom);
                const members = new Map<string, Uint8Array>();
                for (const { name } of await zipEntries(read, size)) {
                    members.set(name, await zipMember(read, size, name));
                }
                expect(await failure(share(bench, { folders, rom }))).toContain('system-capture');
                members.set('recovery.img', new Uint8Array(readFileSync(recovery)));
                const whole = join(bench.root, 'whole.zip');
                writeFileSync(whole, makeZip(members));
                expect((await share(bench, { folders, rom: whole })).android).toBe('current');
            });
        });

        await it('are one question with everything that follows from it', async () => {
            await onShared(async ({ system, phone }, { rom, recovery, zip }) => {
                const planOf = (request: object) =>
                    systemSharedFoldersPlan(system(), { folders, rom, recovery, ...request });
                const text = questionText(sharedFoldersQuestion(await planOf({})));
                for (const part of ['NOT ENCRYPTED', 'Not shared: Documents', 'stay on', 'NOTHING VOUCHES']) {
                    expect(text).toContain(part);
                }
                const sha256 = sha256Of(new Uint8Array(readFileSync(rom)));
                const checked = await planOf({ sha256 });
                expect(
                    questionText(sharedFoldersQuestion(checked)).includes('NOTHING VOUCHES FOR THIS'),
                ).toBe(false);
                expect(sharedFoldersConfirmation(checked)).toContain(
                    `SHARE pictures,videos,music,downloads WITH ${sha256} UPDATER ${checked.rom?.updaterSha256} IN ${checked.recoverySha256} ON fajita`,
                );
                // A recovery somebody names runs as root too, also when only the choice is written.
                const alone = questionText(sharedFoldersQuestion(await planOf({ rom: undefined })));
                expect(alone).toContain('The recovery you gave, recovery.img');
                expect(alone).toContain('no backup');
                const known = { ...checked, recoveryGiven: false };
                expect(questionText(sharedFoldersQuestion(known)).includes('you gave,')).toBe(false);
                expect(await failure(planOf({ sha256: 'a'.repeat(64) }))).toContain('checksum');
                expect(await failure(planOf({ rom: zip('other') }))).toContain('system partition');
                expect(await failure(systemShareFolders(system(), checked, { confirm: 'yes' }))).toContain(
                    'SHARE ',
                );
                expect(phone.log).toStrictEqual([]);
            });
        });

        await it('stay as they are when the zip changed after the question', async () => {
            await onShared(async ({ system }, { disk, rom, recovery, zip }) => {
                const plan = await systemSharedFoldersPlan(system(), { folders, rom, recovery });
                writeFileSync(rom, readFileSync(zip('swapped', '#!/bin/sh\n# map_partition\nexit 0\n')));
                const confirm = sharedFoldersConfirmation(plan);
                expect(await failure(systemShareFolders(system(), plan, { confirm }))).toContain('changed');
                expect(existsSync(join(disk, 'shared', 'shared-folders'))).toBe(false);
            });
        });

        await it('follow no link that the other system left, and are open to no app', async () => {
            await onShared(async (_bench, { disk }) => {
                // The real script of Android, on the disk of the fake phone.
                const script = ANDROID_FILES.find(({ name }) => name === 'shared-folders.sh')?.text ?? '';
                const programs = {
                    log: `echo "$*" >> ${disk}/log`,
                    getprop: 'echo 1',
                    content: ':',
                    mount: `case "$*" in *private*) exit ;; esac
for last; do from=$to; to=$last; done
[ -L "$to" ] || rmdir "$to" && ln -sfn "$from" "$to"`,
                };
                for (const [name, text] of Object.entries(programs)) {
                    writeFileSync(join(disk, 'bin', name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
                }
                const outside = join(disk, 'outside');
                for (const path of [outside, join(disk, 'mnt/pass_through/0')]) {
                    mkdirSync(path, { recursive: true });
                }
                mkdirSync(join(disk, 'emulated/0'), { recursive: true });
                symlinkSync(join(disk, 'emulated'), join(disk, 'mnt/pass_through/0/emulated'));
                for (const name of ['pictures', '.empty']) symlinkSync(outside, join(disk, 'shared', name));
                writeFileSync(join(disk, 'shared/shared-folders'), 'pictures\n');
                const text = onDisk(disk, script).replaceAll('/data/media/0', `${disk}/media`);
                const { stderr } = runProgram(['sh', '-c', text]);
                expect(stderr.includes('syntax')).toBe(false);
                const log = readFileSync(join(disk, 'log'), 'utf8');
                expect(log).toContain('pictures is a link');
                expect(log).toContain('pictures/Camera is a link');
                expect(log.includes('1023:1023')).toBe(false);
                expect(readdirSync(outside)).toStrictEqual([]);
                expect((statSync(join(disk, 'mnt/phone-bench')).mode & 0o777).toString(8)).toBe('700');
                expect(readdirSync(join(disk, 'mnt')).sort()).toStrictEqual(['pass_through', 'phone-bench']);
            });
        });

        await it('change as a job that checks the files again', async () => {
            await onShared(async ({ root, system }, { rom, recovery }) => {
                const jobs = join(root, 'jobs');
                const plan = await systemSharedFoldersPlan(system(), { folders, rom, recovery });
                expect(await failure((async () => startSharedFolders(plan, 'yes', jobs))())).toContain(
                    'SHARE ',
                );
                const { job } = startSharedFolders(plan, sharedFoldersConfirmation(plan), jobs, () => 1);
                const work = (spec: JobSpec) => sharedFoldersWorker(spec, system(), () => undefined);
                expect((await finishJob(join(jobs, job), work)).state).toBe('done');
                writeFileSync(rom, readFileSync(recovery));
                expect((await finishJob(join(jobs, job), work)).state).toBe('failed');
            });
        });

        await it('come in a package that other programs can read', async () => {
            await onBench(async ({ root }) => {
                const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
                const members = [...androidPackage()].map(([name, text]) => [name, encode(text)] as const);
                writeFileSync(join(root, 'a.zip'), makeZip(new Map(members)));
                expect(runProgram(['unzip', '-tqq', join(root, 'a.zip')]).ok).toBe(true);
                for (const [name, text] of androidPackage()) {
                    if (!name.endsWith('.sh')) continue;
                    writeFileSync(join(root, 'script'), text);
                    expect(runProgram(['sh', '-n', join(root, 'script')]).stderr).toBe('');
                }
            });
        });
    });

    /** A boot image of version 2 with a device tree, in a partition of `PARTITION` bytes. */
    const PARTITION = 24 * 4096;
    const bootImage = (commandLine: string, ramdisk: Uint8Array, version = 0): Uint8Array => {
        const tree = new Uint8Array(56);
        const words = new DataView(tree.buffer);
        [0xd00dfeed, 56, 40, 56, 0, 17, 0, 0, 0, 0, 1, 0, 2, 9].forEach((value, at) =>
            words.setUint32(at * 4, value),
        );
        const image = new Uint8Array(PARTITION);
        const header = new DataView(image.buffer);
        image.set(new TextEncoder().encode('ANDROID!'));
        header.setUint32(36, 4096, true);
        header.setUint32(40, 2, true);
        header.setUint32(44, version, true);
        image.set(new TextEncoder().encode(commandLine), 64);
        const sum = new GLib.Checksum(GLib.ChecksumType.SHA1);
        let page = 1;
        for (const [field, part] of [
            [8, new Uint8Array(100)],
            [16, ramdisk],
            [24, new Uint8Array()],
            [1632, new Uint8Array()],
            [1648, tree],
        ] as const) {
            header.setUint32(field, part.length, true);
            image.set(part, page * 4096);
            page += Math.ceil(part.length / 4096);
            if (part.length > 0) sum.update(part);
            const size = new Uint8Array(4);
            new DataView(size.buffer).setUint32(0, part.length, true);
            sum.update(size);
        }
        image.set(
            (sum.get_string().match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16)),
            576,
        );
        return image;
    };
    const ramdiskWith = (name: string): Uint8Array => {
        const entry = (path: string): string => {
            const fields = [1, 0o100644, 0, 0, 1, 0, 0, 0, 0, 0, 0, path.length + 1, 0];
            const head = `070701${fields.map((one) => one.toString(16).padStart(8, '0')).join('')}${path}\0`;
            return head.padEnd(Math.ceil(head.length / 4) * 4, '\0');
        };
        return new Uint8Array(gzipSync(new TextEncoder().encode(entry(name) + entry('TRAILER!!!'))));
    };
    const ANDROID = 'androidboot.hardware=qcom';
    const DEC = 12;
    const linuxBoot = bootImage('console=tty0', ramdiskWith('init'));
    const oldBoot = bootImage(ANDROID, ramdiskWith('init'), DEC);
    const newBoot = bootImage(`${ANDROID} new`, ramdiskWith('init'), DEC);
    const theirRecovery = bootImage(ANDROID, ramdiskWith('system/bin/recovery'), DEC);
    const dtboImage = (): Uint8Array => {
        const dtbo = new Uint8Array(4096);
        const table = new DataView(dtbo.buffer);
        [0xd7b7ab1e, 120, 32, 32, 1, 32, 4096, 0, 56, 64].forEach((value, at) =>
            table.setUint32(at * 4, value),
        );
        dtbo.set(newBoot.slice(3 * 4096, 3 * 4096 + 56), 64);
        return dtbo;
    };
    const UPDATE = `ui_print("LineageOS");
assert(update_dynamic_partitions(package_extract_file("dynamic_partitions_op_list")));
block_image_update(map_partition("system"), package_extract_file("system.transfer.list"), "system.new.dat.br", "system.patch.dat") || abort("E1001");
package_extract_file("boot.img", "/dev/block/bootdevice/by-name/boot");
package_extract_file("recovery.img", "/dev/block/bootdevice/by-name/recovery");`;

    interface Dual {
        readonly rom: string;
        /** A zip like `rom` with other members. */
        romWith(name: string, more: Readonly<Record<string, string | Uint8Array>>): string;
        partition(name: string): Uint8Array;
        readonly saved: () => string[];
    }
    /** Linux in `boot`, Android in `recovery`, and a zip whose installer writes both. */
    const onDual = (work: (bench: Bench, dual: Dual) => Promise<void>) =>
        onOpen(async (bench, { recovery }) => {
            const { root, phone } = bench;
            const encode = (one: string | Uint8Array): Uint8Array =>
                typeof one === 'string' ? new TextEncoder().encode(one) : one;
            const romWith: Dual['romWith'] = (name, more) => {
                const members = {
                    [UPDATE_BINARY]: '# block_image_update\necho "ui_print done"\n',
                    'META-INF/com/google/android/updater-script': UPDATE,
                    'boot.img': newBoot,
                    'dtbo.img': dtboImage(),
                    'recovery.img': new Uint8Array(readFileSync(recovery)),
                    ...more,
                };
                const path = join(root, `${name}.zip`);
                writeFileSync(
                    path,
                    makeZip(new Map(Object.entries(members).map(([key, one]) => [key, encode(one)]))),
                );
                return path;
            };
            phone.partitions.set('boot', linuxBoot);
            phone.partitions.set('modem', new Uint8Array(4096).fill(9));
            phone.partitions.set('recovery', oldBoot);
            phone.onInstaller = () => {
                phone.log.push('installer');
                phone.partitions.set('boot', newBoot);
                phone.partitions.set('recovery', theirRecovery);
            };
            const saved = (): string[] => {
                const directory = join(root, 'backups', 'start-images');
                return existsSync(directory) ? readdirSync(directory) : [];
            };
            const partition = (name: string) => phone.partitions.get(name) ?? new Uint8Array();
            await work(bench, { rom: romWith('lineage', {}), romWith, partition, saved });
        });
    const update = async (
        { system }: Bench,
        request: Parameters<typeof systemUpdateAndroidPlan>[1],
        lines: string[] = [],
    ) => {
        const plan = await systemUpdateAndroidPlan(system(), request);
        const confirm = androidUpdateConfirmation(plan);
        return systemUpdateAndroid(system(), plan, { confirm }, (line) => void lines.push(line));
    };
    const sourceOf = (bytes: Uint8Array) => ({
        bytes: bytes.length,
        read: (at: number, length: number) => bytes.slice(at, at + length),
    });

    await describe('an update of the Android beside a Linux', async () => {
        await it('ends with the Linux in boot and the new Android in recovery', async () => {
            await onDual(async (bench, { rom, partition, saved }) => {
                const { phone, root } = bench;
                const lines: string[] = [];
                const record = await update(bench, { file: rom }, lines);
                expect(sha256Of(partition('boot'))).toBe(sha256Of(linuxBoot));
                const made = openBootImage(sourceOf(partition('recovery')));
                expect([made.commandLine, made.recoveryDtbo, made.avbFooter]).toStrictEqual([
                    `${ANDROID} new`,
                    true,
                    true,
                ]);
                expect(record.writes).toStrictEqual(['super', 'boot', 'recovery']);
                expect(record.lines).toStrictEqual(['done']);
                expect(saved()).toStrictEqual([`fajita-boot-${sha256Of(linuxBoot).slice(0, 16)}.img`]);
                expect(new Uint8Array(readFileSync(record.saved_boot))).toStrictEqual(linuxBoot);
                expect(phone.log).toStrictEqual([
                    'boot open-recovery.img',
                    'root',
                    'push',
                    'installer',
                    'push',
                    'write boot',
                    'push',
                    'write recovery',
                    'unroot',
                    'reboot',
                ]);
                expect(lines).toHaveLength(5);
                expect(readdirSync(join(root, 'cache', 'work'))).toStrictEqual([]);
                expect(existsSync(phone.memory)).toBe(false);
            });
        });

        await it('that fails leaves both systems where they were', async () => {
            await onDual(async (bench, { romWith, partition }) => {
                const { phone } = bench;
                const broken = romWith('broken', {
                    [UPDATE_BINARY]: '# block_image_update\necho "ui_print E1001"\nexit 7\n',
                });
                const said = await failure(update(bench, { file: broken }));
                for (const part of ['status 7', 'E1001', 'Linux is back', '--boot ', 'start-images']) {
                    expect(said).toContain(part);
                }
                expect(sha256Of(partition('boot'))).toBe(sha256Of(linuxBoot));
                expect(sha256Of(partition('recovery'))).toBe(sha256Of(oldBoot));
                expect([phone.link, phone.log.includes('reboot')]).toStrictEqual(['recovery', false]);
            });
        });

        await it('writes again what did not arrive', async () => {
            await onDual(async (bench, { rom, partition }) => {
                const { phone } = bench;
                let lost = 1;
                phone.onWrite = () => lost-- <= 0;
                await update(bench, { file: rom });
                expect(phone.log.filter((line) => line === 'write boot')).toHaveLength(2);
                expect(sha256Of(partition('boot'))).toBe(sha256Of(linuxBoot));
            });
        });

        await it('says how to go on when the Linux does not come back', async () => {
            await onDual(async (bench, { rom, partition, saved }) => {
                const { phone, root } = bench;
                phone.onWrite = (name) => name !== 'boot';
                const said = await failure(update(bench, { file: rom }));
                expect(said).toContain('partition boot could not be written');
                expect(said).toContain('Do not restart');
                // The other system is safe all the same.
                expect(openBootImage(sourceOf(partition('recovery'))).commandLine).toBe(`${ANDROID} new`);

                phone.onWrite = () => true;
                expect(await failure(update(bench, { file: rom }))).toContain('--boot');
                expect(saved()).toHaveLength(1);
                const boot = join(root, 'backups', 'start-images', saved()[0] ?? '');
                await update(bench, { file: rom, boot });
                expect(sha256Of(partition('boot'))).toBe(sha256Of(linuxBoot));
            });
        });

        await it('is refused on a phone with another layout, with nothing changed', async () => {
            const cases: [string, Record<string, Uint8Array>][] = [
                ['holds a recovery', { recovery: theirRecovery }],
                ['no Android starts', { recovery: linuxBoot }],
                ['an Android starts from the boot', { boot: newBoot }],
                ['older Android', { recovery: bootImage(ANDROID, ramdiskWith('init'), DEC + 1) }],
                ['no image', { boot: new Uint8Array(PARTITION) }],
                ['needs ', { recovery: oldBoot.slice(0, 5 * 4096) }],
            ];
            for (const [reason, partitions] of cases) {
                await onDual(async (bench, { rom, saved }) => {
                    for (const [name, bytes] of Object.entries(partitions)) {
                        bench.phone.partitions.set(name, bytes);
                    }
                    expect(await failure(update(bench, { file: rom }))).toContain(reason);
                    expect(bench.phone.log.includes('push')).toBe(false);
                    if (partitions.boot !== undefined) expect(saved()).toStrictEqual([]);
                });
            }
            await onDual(async (bench, { rom }) => {
                bench.phone.partitions.delete('boot');
                bench.phone.partitions.set('boot_a', linuxBoot);
                expect(await failure(update(bench, { file: rom }))).toContain('no single boot');
            });
        });

        await it('is refused before the question when the zip writes more, or nobody can say what', async () => {
            await onDual(async (bench, { rom, romWith }) => {
                const script = 'META-INF/com/google/android/updater-script';
                const cases: [string, Record<string, string | Uint8Array>][] = [
                    [
                        'also writes modem, xbl',
                        {
                            [script]: `${UPDATE}
package_extract_file("NON-HLOS.bin", "/dev/block/bootdevice/by-name/modem");
package_extract_file("xbl.elf", "/dev/block/by-name/xbl");`,
                        },
                    ],
                    ['run_program /tmp/flash.sh', { [script]: `${UPDATE}\nrun_program("/tmp/flash.sh");` }],
                    ['no whole Android', { [script]: 'ui_print("nothing");' }],
                    ['an installer of its own', { [UPDATE_BINARY]: '#!/sbin/sh\n# block_image_update\n' }],
                    ['do not belong together', { 'dtbo.img': new Uint8Array(100) }],
                ];
                for (const [index, [reason, more]] of cases.entries()) {
                    const said = await failure(update(bench, { file: romWith(`bad${index}`, more) }));
                    if (index < 4) expect(said).toContain(reason);
                    else expect(said.length > 0).toBe(true);
                }
                expect(await failure(update(bench, { file: rom, sha256: 'a'.repeat(64) }))).toContain(
                    'checksum',
                );
                const boot = join(bench.root, 'android-boot.img');
                writeFileSync(boot, newBoot);
                expect(await failure(update(bench, { file: rom, boot }))).toContain('not a Linux');
                expect(bench.phone.log).toStrictEqual([]);
            });
        });

        await it('is one question, and a job that checks the files again', async () => {
            await onDual(async ({ root, system }, { rom, romWith }) => {
                const plan = await systemUpdateAndroidPlan(system(), { file: rom });
                const text = questionText(androidUpdateQuestion(plan));
                for (const part of ['super, boot, recovery', 'NOTHING VOUCHES', 'saves the start image']) {
                    expect(text).toContain(part);
                }
                const confirm = androidUpdateConfirmation(plan);
                expect(confirm).toContain(`WITH ${plan.sha256} UNCHECKED IMAGES ${plan.imagesSha256} IN `);
                const jobs = join(root, 'jobs');
                expect(await failure((async () => startUpdateAndroid(plan, 'yes', jobs))())).toContain(
                    'UPDATE ANDROID',
                );
                const { job } = startUpdateAndroid(plan, confirm, jobs, () => 1);
                const run = (spec: JobSpec) => updateAndroidWorker(spec, system(), () => undefined);
                expect((await finishJob(join(jobs, job), run)).state).toBe('done');
                writeFileSync(rom, readFileSync(romWith('swapped', { more: 'x' })));
                expect((await finishJob(join(jobs, job), run)).state).toBe('failed');
            });
        });
    });

    await describe('an install with steps in the recovery', async () => {
        const STEPS: readonly InstallStep[] = [
            { kind: 'flash', partition: 'recovery', file: 'recovery-image' },
            { kind: 'reboot', to: 'recovery', opened: 'skip' },
            { kind: 'person', text: () => 'Apply update', until: 'sideload', opened: 'skip' },
            { kind: 'sideload', file: 'package' },
            { kind: 'person', text: () => 'Reboot system now', opened: 'restart' },
        ];
        const run = async (
            { site, root, plan, install: start, phone, events }: Bench,
            recovery: Uint8Array,
            installer: Readonly<Record<string, string>> = { [UPDATE_BINARY]: INSTALLER },
        ) => {
            const files = [
                ['recovery-image', recovery],
                ['package', zipOf(root, 'system', installer)],
            ] as const;
            const release = files.map(([role, body]): ImageFile => {
                site.files.set(`/${role}`, body);
                const check: Check = { kind: 'sha256', sha256: sha256Of(body) };
                return { role, name: role, url: `${ORIGIN}/${role}`, check };
            });
            return start(plan(STEPS, release), {
                personDone: async () => undefined,
                onEvent: (event) => {
                    events.push(event);
                    if (event.kind === 'person' && event.waits) phone.plug('sideload');
                },
            });
        };
        const people = ({ events }: Bench): number => events.filter(({ kind }) => kind === 'person').length;

        await it('does them itself when it can open the recovery', async () => {
            await onOpen(async (bench) => {
                const stored = await run(bench, recoveryImage());
                const { record } = stored;
                expect(record.error).toBeUndefined();
                expect(record.steps.map(({ result }) => result)).toStrictEqual([
                    'done',
                    'skipped',
                    'skipped',
                    'done',
                    'done',
                ]);
                expect(people(bench)).toBe(0);
                expect(bench.phone.log).toStrictEqual([
                    'flash recovery 0-recovery-image',
                    'erase userdata',
                    'boot open-recovery.img',
                    'root',
                    'unroot',
                    'root',
                    'push',
                    'unroot',
                    'reboot',
                ]);
                expect(record.recovery).toStrictEqual({ opened: true });
                const report = systemReport(bench.system(), { outcome: 'worked' });
                expect(report.text).toContain('did not check the signature');
            });
        });

        await it('falls back to the person when it cannot, and says why', async () => {
            const boot = { [UPDATE_BINARY]: INSTALLER };
            const cases: [
                string,
                Uint8Array,
                Readonly<Record<string, string>>,
                (phone: FakePhone) => void,
            ][] = [
                ['no installer', recoveryImage(), { 'payload.bin': 'x' }, () => undefined],
                ['can erase the data', recoveryImage('wait'), boot, () => undefined],
                ['no boot image', new Uint8Array(9000), boot, () => undefined],
                [
                    'not allowed',
                    recoveryImage(),
                    boot,
                    (phone) => (phone.onBoot = () => answer('', "FAILED (remote: 'not allowed')", 1)),
                ],
                ['memory', recoveryImage(), boot, (phone) => (phone.freeMemory = 1000)],
            ];
            for (const [reason, recovery, files, change] of cases) {
                await onOpen(async (bench) => {
                    change(bench.phone);
                    const { record } = await run(bench, recovery, files);
                    expect([record.result, record.error]).toStrictEqual(['done', undefined]);
                    expect(record.recovery?.opened).toBe(false);
                    expect(JSON.stringify(record.recovery)).toContain(reason);
                    expect(people(bench)).toBe(2);
                    expect(bench.phone.log).toContain('sideload 1-package');
                });
            }
        });

        await it('ends with the installer when that fails, and when another phone shows up', async () => {
            await onOpen(async (bench) => {
                const { record } = await run(bench, recoveryImage(), {
                    [UPDATE_BINARY]: '#!/bin/sh\nexit 7\n',
                });
                expect([record.result, record.failedStep]).toStrictEqual(['failed', 4]);
                expect(record.error).toContain('status 7');
                expect(people(bench)).toBe(0);
            });
            await onOpen(async (bench) => {
                const { phone } = bench;
                phone.onBoot = () => {
                    phone.unplug();
                    phone.after(8, () => {
                        phone.serial = 'OTHER0002';
                        phone.plug('fastboot');
                    });
                    return answer();
                };
                const { record } = await run(bench, recoveryImage());
                expect([record.failedStep, people(bench)]).toStrictEqual([2, 0]);
                expect(record.error).toContain('another phone');
            });
        });
    });
};

/** Many real programs on a real partition table and a real ext4. */
export const testSuiteSharedPartition = sharedPartition;

export const testSuiteOpenedRecoveries = openedRecoveries;

/** Everything else about systems. */
export const testSuiteSystems = async () => {
    await linuxPhones();
    await tries();
    await backups();
    await detection();
    await offers();
    await downloads();
    await installs();
};
