// Makes the partition `shared` out of the end of `linux`, and takes it away again.
//
// THE ONLY PLACE OF THE BENCH THAT WRITES A PARTITION TABLE. docs/shared-partition.md has the reasons for the order:
// Linux gets smaller before the table says so, and larger only after it. One of the two copies of the table is whole
// at any time, and the phone does not restart before both were read back.

import GLib from 'gi://GLib';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
    InstallError,
    LINUX_PARTITION,
    PartitionChangeFailed,
    SHARED_PARTITION,
    UsageError,
    _,
    fmt,
    partitionBytes,
    partitionNamed,
    planSharedPartition,
    planWithoutShared,
    plainRows,
    readPartitionTable,
    requirePartitionConfirmation,
    requireTried,
    requireUnlocked,
    reservedBytes,
    sameTable,
    soundCopy,
    tablePieces,
} from '@phone-bench/core';
import type {
    DiskEnds,
    DiskSide,
    PartitionChangePlan,
    PartitionChangeState,
    PartitionTable,
    PhoneModel,
    PlannedPartition,
} from '@phone-bench/core';

import type {
    DetectedPhone,
    PackageOptions,
    PartitionChangeRequest,
    PartitionChangeResult,
    PartitionWayBack,
} from './api.js';
import { isBackedUp } from './backup.js';
import { drainingPercent } from './computer.js';
import { SPARE_BYTES } from './download.js';
import { Sha256 } from './files.js';
import { DIRECTORY } from './open-recovery.js';
import { inOpenRecovery, recoveryFor, withOpened } from './opened.js';
import type { OpenedWork } from './opened.js';
import { stampId, withPhone, withRoot } from './partitions.js';
import { PhoneDisk, requireSamePlace } from './phone-disk.js';
import type { Place } from './phone-disk.js';
import { workDirectory } from './prepare.js';
import { lastWords } from './restart.js';
import { messageOf } from './seams.js';
import type { SystemsContext } from './seams.js';
import { notExt4, onDisk, sharedExists } from './shared-partition.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const LOW_PERCENT = 50;
const ATTEMPTS = 3;
const RETRY_MS = 5 * SECOND;
const POLL_MS = 2 * SECOND;
/** A full Linux of many GB takes its time. */
const LONGEST_MS = 3 * 60 * MINUTE;
/** The work goes on without the cable. After this long nobody plugs it in again. */
const AWAY_MS = 10 * MINUTE;
const TOOLS = ['e2fsck', 'resize2fs', 'mke2fs', 'setsid', 'pidof', 'sha256sum', 'dd', 'tail'];
const SAVED = 'partition-tables';
const RECORD = 'table.json';
/** A file system fills its partition when less than this is missing. */
const ROUNDING = 1024 * 1024;

const endsSha256 = (ends: DiskEnds, table: PartitionTable): string =>
    new Sha256()
        .update(reservedBytes(ends, 'head', table))
        .update(reservedBytes(ends, 'tail', table))
        .hex();

// ---- The saved tables

/** A change of the table, as it lies on this computer: `whole` has no `shared`, `cut` has one. */
interface SavedTables {
    readonly codename: string;
    readonly createdAt: string;
    readonly change: PartitionChangePlan['change'];
    readonly sectorSize: number;
    readonly sectors: number;
}

const savedRoot = ({ backupsRoot }: SystemsContext): string => join(backupsRoot, SAVED);

function saveTables(context: SystemsContext, { model, change, from, to }: PartitionChangePlan): string {
    const root = savedRoot(context);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (context.freeBytes(root) < SPARE_BYTES) {
        throw new InstallError(_('there is not enough space on this computer for the backup'));
    }
    const { id, createdAt } = stampId(model.codename);
    const partial = join(root, `${id}.partial`);
    mkdirSync(partial, { mode: 0o700 });
    const write = (name: string, data: Uint8Array | string): void =>
        writeFileSync(join(partial, name), data, { mode: 0o600 });
    for (const [name, ends] of [
        ['old', from],
        ['new', to],
    ] as const) {
        write(`${name}-head.img`, ends.head);
        write(`${name}-tail.img`, ends.tail);
    }
    const { sectorSize, sectors } = from;
    const record: SavedTables = { codename: model.codename, createdAt, change, sectorSize, sectors };
    write(RECORD, `${JSON.stringify(record, null, 4)}\n`);
    const path = join(root, id);
    renameSync(partial, path);
    return path;
}

/** Without one this computer never wrote a table on any phone. */
const hasSavedTables = (context: SystemsContext): boolean =>
    existsSync(savedRoot(context)) && readdirSync(savedRoot(context)).some((id) => !id.endsWith('.partial'));

/**
 * The table without `shared` for a phone where a change broke off between the two copies: one end holds what a
 * saved change had there before or after. Undefined when no saved change knows this disk.
 */
function brokenOff(context: SystemsContext, codename: string, now: DiskEnds): DiskEnds | undefined {
    const root = savedRoot(context);
    if (!existsSync(root)) return undefined;
    for (const id of readdirSync(root).sort().reverse()) {
        if (id.endsWith('.partial')) continue;
        try {
            const path = join(root, id);
            const saved = JSON.parse(readFileSync(join(path, RECORD), 'utf8')) as SavedTables;
            const read = (name: string): DiskEnds => ({
                sectorSize: saved.sectorSize,
                sectors: saved.sectors,
                head: new Uint8Array(readFileSync(join(path, `${name}-head.img`))),
                tail: new Uint8Array(readFileSync(join(path, `${name}-tail.img`))),
            });
            if (saved.codename !== codename) continue;
            const [old, fresh] = [read('old'), read('new')];
            const whole = saved.change === 'make' ? old : fresh;
            const table = readPartitionTable(whole);
            const knows = (side: DiskSide): boolean =>
                [old, fresh].some((ends) => sameTable(now, ends, table, [side]));
            // A whole copy that this change did not write is somebody else's: the bench leaves it alone.
            const sound = (['head', 'tail'] as const).filter((side) => soundCopy(now, side));
            const known = sound.length > 0 && sound.every(knows);
            if (known) return whole;
        } catch {
            continue; // not a whole record
        }
    }
    return undefined;
}

// ---- The plan

/** Refuses a phone or a computer that may lose its power on the way. */
async function requirePower(context: SystemsContext, disk: PhoneDisk): Promise<void> {
    const said = (await disk.say('cat /sys/class/power_supply/battery/capacity 2>/dev/null')).trim();
    const phone = /^\d{1,3}$/.test(said) ? Number(said) : undefined;
    if (phone === undefined) {
        throw new InstallError(_('the phone does not say how full its battery is'));
    }
    if (phone < LOW_PERCENT) {
        throw new InstallError(
            fmt(_('the battery of the phone is at {percent} %; this needs at least {least} %'), {
                percent: phone,
                least: LOW_PERCENT,
            }),
        );
    }
    const computer = drainingPercent(context.classRoot);
    if (computer !== undefined && computer < LOW_PERCENT) {
        throw new InstallError(
            fmt(_('the battery of this computer is at {percent} %; connect it to power first'), {
                percent: computer,
            }),
        );
    }
}

type Draft = Pick<
    PartitionChangePlan,
    | 'change'
    | 'from'
    | 'to'
    | 'fromSha256'
    | 'toSha256'
    | 'linux'
    | 'shared'
    | 'linuxNow'
    | 'linuxBlocks'
    | 'lost'
    | 'brokeOff'
>;

const planned = (table: PartitionTable, name: string): PlannedPartition => {
    const found = partitionNamed(table, name);
    if (found === undefined) {
        throw new InstallError(fmt(_('the phone has no partition with the name "{name}"'), { name }));
    }
    const { number, first, last } = found;
    return { number, name, first, last, bytes: partitionBytes(table, found) };
};

async function draftMake(disk: PhoneDisk, bytes: number, guid: string): Promise<Draft> {
    const place = await disk.place(LINUX_PARTITION);
    const from = await disk.ends(place);
    const table = readPartitionTable(from);
    requireSamePlace(table, LINUX_PARTITION, place);
    if (place.shared) throw new InstallError(sharedExists());
    const linuxNow = await disk.ext4(place.device);
    if (linuxNow === undefined) throw new InstallError(notExt4());
    const minimum = await disk.smallest(place.device, linuxNow);
    const facts = { ends: from, table, linux: linuxNow, ...(minimum !== undefined && { minimum }) };
    const { ends: to, linux, shared, linuxBlocks } = planSharedPartition(facts, bytes, guid);
    return {
        change: 'make',
        from,
        to,
        fromSha256: endsSha256(from, table),
        toSha256: endsSha256(to, table),
        linux,
        shared,
        linuxNow,
        linuxBlocks,
        brokeOff: false,
    };
}

/** The table on the phone, or undefined when it has a fault. */
function tableOrFault(ends: DiskEnds): PartitionTable | InstallError {
    try {
        return readPartitionTable(ends);
    } catch (error) {
        if (error instanceof InstallError) return error;
        throw error;
    }
}

async function draftUndo(context: SystemsContext, codename: string, disk: PhoneDisk): Promise<Draft> {
    // The kernel may still have the table from before a change that broke off, so its sizes count for nothing here.
    const place = await disk.place(LINUX_PARTITION);
    const from = await disk.ends(place);
    const now = tableOrFault(from);
    const linuxNow = await disk.ext4(place.device);
    if (linuxNow === undefined) throw new InstallError(notExt4());

    let to = from;
    let table: PartitionTable;
    let shared: PlannedPartition | undefined;
    let lost: number | undefined;
    const brokeOff = now instanceof InstallError;
    if (brokeOff) {
        const whole = brokenOff(context, codename, from);
        if (whole === undefined) throw now;
        to = whole;
        table = readPartitionTable(whole);
    } else if (partitionNamed(now, SHARED_PARTITION) !== undefined) {
        shared = planned(now, SHARED_PARTITION);
        ({ ends: to, table } = planWithoutShared(from));
        if (place.shared) {
            const { device } = await disk.place(SHARED_PARTITION);
            lost = (await disk.ext4(device))?.used;
        }
    } else table = now;

    const linux = planned(table, LINUX_PARTITION);
    if (linuxNow.bytes > linux.bytes) {
        throw new InstallError(
            _('the file system of Linux is larger than its partition; something went wrong there before'),
        );
    }
    if (to === from && linux.bytes - linuxNow.bytes < ROUNDING) {
        throw new InstallError(
            _('there is nothing to take back: the phone has no partition "shared", and Linux fills its own'),
        );
    }
    return {
        change: 'undo',
        from,
        to,
        fromSha256: endsSha256(from, table),
        toSha256: endsSha256(to, table),
        linux,
        ...(shared !== undefined && { shared }),
        linuxNow,
        linuxBlocks: Math.floor(linux.bytes / linuxNow.blockSize),
        ...(lost !== undefined && { lost }),
        brokeOff,
    };
}

/** See `SystemsBackend.partitionWayBack`. */
export const partitionWayBack = (
    context: SystemsContext,
    codename: string,
    port: string,
): Promise<PartitionWayBack> =>
    onDisk(context, port, async (disk) => {
        const { linux, linuxNow, shared, lost, brokeOff } = await draftUndo(context, codename, disk);
        return {
            linux,
            linuxNow,
            ...(shared !== undefined && { shared }),
            ...(lost !== undefined && { lost }),
            brokeOff,
        };
    });

/** See `SystemsBackend.brokenPartition`. */
export async function brokenPartition(
    context: SystemsContext,
    codename: string,
    port: string,
): Promise<PartitionWayBack | undefined> {
    if (!hasSavedTables(context)) return undefined;
    const sound = await onDisk(context, port, async (disk) => {
        const ends = await disk.ends(await disk.place(LINUX_PARTITION));
        return !(tableOrFault(ends) instanceof InstallError);
    });
    return sound ? undefined : partitionWayBack(context, codename, port);
}

/** See `SystemsBackend.planPartitionChange`. */
export async function planPartitionChange(
    context: SystemsContext,
    model: PhoneModel,
    phone: DetectedPhone,
    { bytes, recovery: given, guid = GLib.uuid_string_random() }: PartitionChangeRequest,
): Promise<PartitionChangePlan> {
    const { port, facts, problem } = phone;
    requireTried(model);
    if (problem !== undefined) throw new InstallError(problem);
    if (!GLib.uuid_string_is_valid(guid)) throw new UsageError(_('this is no GUID'));
    const recovery = await recoveryFor(context, model.codename, given, undefined);
    // Opened here already: no question that ends in a refusal.
    const recoverySha256 = await withOpened(context, recovery, undefined, (_image, _directory, found) =>
        Promise.resolve(found),
    );
    const draft = await onDisk(context, port, async (disk, seen) => {
        requireUnlocked(seen);
        await requirePower(context, disk);
        return bytes === undefined
            ? await draftUndo(context, model.codename, disk)
            : await draftMake(disk, bytes, guid);
    });
    return {
        model,
        port,
        ...draft,
        ...(bytes !== undefined && { wanted: bytes }),
        guid,
        recovery,
        recoverySha256,
        recoveryGiven: given !== undefined,
        backedUp: facts.backedUp === true || isBackedUp(context, facts.serial),
    };
}

// ---- The run

/** Neither the new table nor the old one is known to be whole on the phone. */
class TableBroken extends InstallError {}

/** The phone in its opened recovery, with root, for the steps of the change. */
class Changer {
    constructor(
        private readonly context: SystemsContext,
        private readonly disk: PhoneDisk,
        /** An empty directory on this computer. */
        private readonly directory: string,
    ) {}

    /** Refuses a recovery that lacks a program, before the first step and not in the middle. */
    async requireTools(): Promise<void> {
        const said = await this.disk.say(
            `for p in ${TOOLS.join(' ')}; do command -v $p > /dev/null || echo "missing $p"; done; echo looked`,
        );
        const missing = [...said.matchAll(/^missing (\w+)$/gm)].map(([, name]) => name);
        if (missing.length === 0 && /^looked$/m.test(said)) return;
        throw new InstallError(
            fmt(_('the recovery of this phone has no {names}, so the bench cannot do this there'), {
                names: missing.join(', ') || TOOLS.join(', '),
            }),
        );
    }

    /** Refuses a partition something uses: a mount, a mapping on top of it, or a program from an earlier run. */
    async requireIdle(): Promise<void> {
        if (/\d/.test(await this.disk.say('pidof e2fsck resize2fs mke2fs'))) {
            throw new InstallError(
                _('the phone still works on a file system from an earlier run; wait until it has ended'),
            );
        }
        const { shared } = await this.disk.place(LINUX_PARTITION);
        for (const name of [LINUX_PARTITION, ...(shared ? [SHARED_PARTITION] : [])]) {
            const { device } = await this.disk.place(name);
            const said = await this.disk.say(
                [
                    `d=$(cat /sys/class/block/${device}/dev)`,
                    `for f in /proc/mounts /proc/self/mountinfo; do [ -r $f ] || echo "used $f"; done`,
                    // By its number: a mount can name the device in many ways.
                    'while read -r a b c rest; do if [ "$c" = "$d" ]; then echo "used mount"; fi; done < /proc/self/mountinfo',
                    `while read -r a rest; do case "$(readlink -f "$a")" in */${device}) echo "used mount";; esac; done < /proc/mounts`,
                    `for h in /sys/class/block/${device}/holders/*; do if [ -e "$h" ]; then echo "used holder"; fi; done`,
                    'echo "looked $d"',
                ].join('; '),
            );
            // No answer is no yes.
            if (/^looked \d+:\d+$/m.test(said) && !/^used /m.test(said)) continue;
            throw new InstallError(
                fmt(_('something on the phone uses the partition "{name}"; the bench does not touch it'), {
                    name,
                }),
            );
        }
    }

    /** `resize2fs` compares the time of the last check with the last mount, and the recovery's clock is wrong. */
    async setClock(): Promise<void> {
        const now = Math.floor(Date.now() / SECOND);
        await this.disk.shell(`date @${now} > /dev/null`);
        const said = Number((await this.disk.say('date +%s')).trim());
        if (Math.abs(said - now) < 10 * 60) return;
        throw new InstallError(_('the clock of the phone could not be set'));
    }

    /**
     * Runs a program that must not be cut off. It belongs to no shell of the cable: without one it goes on, and the
     * bench asks for its end again and again.
     */
    private async runToItsEnd(command: string, good: readonly number[]): Promise<void> {
        const { disk, context } = this;
        const [log, status] = [`${DIRECTORY}/log`, `${DIRECTORY}/status`];
        await disk.shell(`rm -rf ${DIRECTORY} && mkdir -m 700 ${DIRECTORY}`);
        const inner = `${command} > ${log} 2>&1; echo \\$? > ${status}.new; mv ${status}.new ${status}`;
        await disk.shell(`setsid sh -c "${inner}" < /dev/null > /dev/null 2>&1 &`);
        const { clock } = context;
        const end = clock.now() + LONGEST_MS;
        let heard = clock.now();
        for (;;) {
            const said = await disk.say(`cat ${status} 2>/dev/null; echo here`);
            if (/^here$/m.test(said)) heard = clock.now();
            const code = /^(\d{1,3})$/m.exec(said)?.[1];
            if (code !== undefined) {
                if (good.includes(Number(code))) return;
                const words = plainRows(await disk.say(`tail -n 6 ${log}`)).join('\n');
                const program = command.split(' ')[0] ?? '';
                throw new InstallError(
                    `${fmt(_('{program} ended with status {status}'), { program, status: code })}\n${words}`,
                );
            }
            if (clock.now() - heard > AWAY_MS || clock.now() > end) {
                throw new InstallError(
                    _(
                        'the phone no longer answers, but the work on the file system goes on there. Leave it switched on, connect it again and wait before you do anything else.',
                    ),
                );
            }
            await clock.sleep(POLL_MS);
        }
    }

    /** Status 1: it found something and repaired it. */
    private check = (device: string): Promise<void> =>
        this.runToItsEnd(`e2fsck -f -p /dev/block/${device}`, [0, 1]);

    checkLinux = async (): Promise<void> => this.check((await this.disk.place(LINUX_PARTITION)).device);

    /** Gives the file system of Linux exactly this many blocks and looks whether it has them. */
    async resizeLinux(blocks: number, blockSize: number): Promise<void> {
        const { device } = await this.disk.place(LINUX_PARTITION);
        await this.runToItsEnd(`resize2fs /dev/block/${device} ${blocks}`, [0]);
        await this.check(device);
        await this.disk.say('sync; echo 3 > /proc/sys/vm/drop_caches');
        if ((await this.disk.ext4(device))?.bytes === blocks * blockSize) return;
        throw new InstallError(_('the file system of Linux did not get the size it should have'));
    }

    async makeShared(plan: PartitionChangePlan): Promise<void> {
        const place = await this.disk.place(SHARED_PARTITION);
        requireSamePlace(readPartitionTable(plan.to), SHARED_PARTITION, place);
        // The options leave out what the older kernel of Android cannot read. 1023 is its media storage.
        await this.runToItsEnd(
            `mke2fs -q -F -t ext4 -L ${SHARED_PARTITION} -m 0 -O ^orphan_file,^metadata_csum_seed -E root_owner=1023:1023 /dev/block/${place.device}`,
            [0],
        );
        await this.disk.say('sync; echo 3 > /proc/sys/vm/drop_caches');
        const made = await this.disk.ext4(place.device);
        if (made !== undefined && place.size - made.bytes < ROUNDING) return;
        throw new InstallError(_('the new partition did not get its file system'));
    }

    /** Throws when the table is not, byte for byte, the one that was read before the question. */
    async requireUnchanged({ from, to }: PartitionChangePlan): Promise<Place> {
        const place = await this.disk.place(LINUX_PARTITION);
        if (sameTable(await this.disk.ends(place), from, readPartitionTable(to))) return place;
        throw new InstallError(
            _(
                'the partition table of the phone is another one than before the question; nothing was written to it',
            ),
        );
    }

    private async writeCopy(
        place: Place,
        to: DiskEnds,
        side: DiskSide,
        table: PartitionTable,
    ): Promise<void> {
        const { disk } = this;
        const holds = async (): Promise<boolean> => {
            try {
                return sameTable(await disk.ends(place), to, table, [side]);
            } catch (error) {
                // The cable may be gone for a moment: the next attempt looks again.
                if (error instanceof InstallError) return false;
                throw error;
            }
        };
        const file = join(this.directory, 'table-piece');
        const copy = `${DIRECTORY}/piece`;
        let words = '';
        for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
            if (await holds()) return;
            if (attempt > 0) await this.context.clock.sleep(RETRY_MS);
            for (const { sector, bytes } of tablePieces(to, side)) {
                writeFileSync(file, bytes, { mode: 0o600 });
                await disk.shell(`rm -rf ${DIRECTORY} && mkdir -m 700 ${DIRECTORY}`);
                const sent = await disk.push(file, copy);
                const sum = new Sha256().update(bytes).hex();
                if (!sent.ok || (await disk.say(`sha256sum ${copy}`)).split(/\s/)[0] !== sum) {
                    words = lastWords(sent);
                    break;
                }
                // Read again from the storage and not from the memory.
                const answer = await disk.shell(
                    `dd if=${copy} of=/dev/block/${place.disk} bs=${to.sectorSize} seek=${sector} conv=notrunc 2>/dev/null && sync && echo 3 > /proc/sys/vm/drop_caches`,
                );
                words = lastWords(answer);
                // No header over entries that are not there.
                if (!answer.ok) break;
            }
        }
        if (await holds()) return;
        throw new InstallError(words || _('the storage does not hold what was written'));
    }

    /**
     * Writes both copies, a broken one first: so one of them is whole at any time. The one at the end of the disk
     * comes first otherwise, because a phone may read only the other one.
     */
    private async writeBoth(place: Place, now: DiskEnds, to: DiskEnds, table: PartitionTable): Promise<void> {
        const sides: DiskSide[] = soundCopy(now, 'head') ? ['tail', 'head'] : ['head', 'tail'];
        for (const side of sides) await this.writeCopy(place, to, side, table);
        const last = await this.disk.ends(place);
        if (!sameTable(last, to, table) || tableOrFault(last) instanceof InstallError) {
            throw new InstallError(_('the storage does not hold what was written'));
        }
    }

    /** Writes the new table. When that fails it puts the old one back, and says when that failed too. */
    async writeTable(plan: PartitionChangePlan): Promise<void> {
        const { from, to } = plan;
        const table = readPartitionTable(to);
        const place = await this.requireUnchanged(plan);
        try {
            await this.writeBoth(place, from, to, table);
        } catch (error) {
            try {
                // A table that had a fault before is no way back.
                if (tableOrFault(from) instanceof InstallError) throw error;
                await this.writeBoth(place, await this.disk.ends(place), from, table);
            } catch {
                throw new TableBroken(messageOf(error));
            }
            throw new InstallError(
                [messageOf(error), _('The bench put the old partition table back and read it back.')].join(
                    '\n',
                ),
            );
        }
    }

    clean = async (): Promise<void> => void (await this.disk.shell(`rm -rf ${DIRECTORY}`));
}

/** See `SystemsBackend.changePartition`. */
export async function changePartition(
    context: SystemsContext,
    plan: PartitionChangePlan,
    options: PackageOptions,
): Promise<PartitionChangeResult> {
    requirePartitionConfirmation(plan, options.confirm);
    const { model, port, change, recovery, recoverySha256, linuxBlocks, linuxNow } = plan;
    requireTried(model);
    const make = change === 'make';
    const table = plan.fromSha256 !== plan.toSha256;
    const say = (kind: 'resize' | 'table' | 'format'): void => options.onEvent?.({ kind });
    /** What a person reads when it fails from here on. */
    let after: { readonly state: PartitionChangeState; readonly hint: string } | undefined;
    let saved: string | undefined;

    const work = async (
        opened: OpenedWork,
        without?: () => Promise<PartitionChangeResult>,
    ): Promise<PartitionChangeResult> => {
        const { directory, begin, reopen } = opened;
        const step = (
            phone: OpenedWork['phone'],
            run: (changer: Changer, disk: PhoneDisk) => Promise<void>,
        ) =>
            withRoot(context, phone, async (asRoot) => {
                const disk = new PhoneDisk(context, phone.target, asRoot, join(directory, 'piece'));
                const changer = new Changer(context, disk, directory);
                await run(changer, disk);
                await changer.clean();
                return true;
            });
        const grow = async (changer: Changer): Promise<void> => {
            after = {
                state: 'not-grown',
                hint: _(
                    'The partition table is right, but the file system of Linux does not fill its partition yet. Run system-shared-partition --undo again.',
                ),
            };
            await changer.setClock();
            await changer.checkLinux();
            say('resize');
            await changer.resizeLinux(linuxBlocks, linuxNow.blockSize);
        };

        // The first look decides whether this recovery is open. Nothing is changed before `begin`.
        const ready = await withRoot(
            context,
            opened.phone,
            () => Promise.resolve(true),
            without === undefined ? undefined : () => Promise.resolve(false),
        );
        if (!ready && without !== undefined) return without();

        await step(opened.phone, async (changer, disk) => {
            await requirePower(context, disk);
            await changer.requireTools();
            await changer.requireIdle();
            await changer.requireUnchanged(plan);
            if (table) saved = saveTables(context, plan);
            begin();
            if (make) {
                after = {
                    state: 'untouched',
                    hint: _('The partition table is as it was, and Linux still has its whole partition.'),
                };
                await changer.setClock();
                await changer.checkLinux();
                say('resize');
                after = {
                    state: 'smaller',
                    hint: _(
                        'The partition table is as it was. The file system of Linux may be smaller already: run the same command again, or system-shared-partition --undo.',
                    ),
                };
                await changer.resizeLinux(linuxBlocks, linuxNow.blockSize);
            }
            if (!table) return grow(changer);
            say('table');
            // Something may have started since the first look.
            await changer.requireIdle();
            try {
                await changer.writeTable(plan);
            } catch (error) {
                if (error instanceof TableBroken) {
                    after = {
                        state: 'broken',
                        hint: fmt(
                            _(
                                'DO NOT RESTART THE PHONE and leave it on the cable: its partition table may be broken. Run system-shared-partition --undo now. The old and the new table are saved in {path}.',
                            ),
                            { path: saved ?? '' },
                        ),
                    };
                }
                throw error;
            }
        });
        if (table) {
            after = make
                ? {
                      state: 'not-ready',
                      hint: _(
                          'The new partition table is on the phone, but the partition "shared" is not ready. Run system-shared-partition --undo, then make it again.',
                      ),
                  }
                : {
                      state: 'not-grown',
                      hint: _(
                          'The partition "shared" is gone, but the file system of Linux does not fill its partition yet: run system-shared-partition --undo again.',
                      ),
                  };
            await step(await reopen(), async (changer, disk) => {
                const { to } = plan;
                const place = await disk.place(LINUX_PARTITION);
                const now = readPartitionTable(to);
                if (!sameTable(await disk.ends(place), to, now)) {
                    throw new InstallError(_('the storage does not hold what was written'));
                }
                requireSamePlace(now, LINUX_PARTITION, place);
                await changer.requireIdle();
                if (!make) return grow(changer);
                say('format');
                await changer.makeShared(plan);
            });
        }
        return saved === undefined ? {} : { saved };
    };
    try {
        const { result } = await inOpenRecovery<PartitionChangeResult>(
            context,
            {
                model,
                port,
                recovery,
                recoverySha256,
                stay: false,
                purpose: 'phone-bench system-shared-partition',
                reason: _('The partition table of a phone is being changed'),
            },
            options,
            work,
        );
        return result;
    } catch (error) {
        if (after === undefined || !(error instanceof InstallError)) throw error;
        throw new PartitionChangeFailed(messageOf(error), after.hint, after.state, saved);
    }
}
