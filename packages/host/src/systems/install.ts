// Runs an install plan on a phone.
//
// EVERYTHING IS CHECKED FIRST. All files are downloaded, checked and unpacked
// before the phone gets its first command. From the first write on nothing
// stops the run but a failure: a phone with half a system is the worst result.
//
// THE PHONE IS READ AGAIN BEFORE EVERY WRITE, not only after a restart. It
// costs milliseconds, and somebody may have plugged in another phone.

import GLib from 'gi://GLib';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

import {
    InstallError,
    LeaseBusy,
    UsageError,
    _,
    checkSteps,
    cleanText,
    firstBootloaderStep,
    fmt,
    inEnglish,
    matchAgain,
    recognitionHint,
    rememberPhone,
    requireConfirmation,
    requireReady,
    requireSlot,
    sideloadOrder,
    stepText,
} from '@phone-bench/core';
import type {
    ImageFile,
    InstallPlan,
    InstallRecord,
    InstallStep,
    KnownPhone,
    Match,
    PhoneFacts,
} from '@phone-bench/core';

import { pidAlive } from '../jobs.js';
import type { ProgramResult } from '../program.js';
import { peerPort } from '../sysfs-usb.js';
import { LEASE_ID } from '../xiaomi/fastboot.js';
import type { InstallEvent, InstallOptions, StoredRecord } from './api.js';
import { isBackedUp, saveUnique } from './backup.js';
import { canAsk } from './partitions.js';
import { keepAwake, readComputer } from './computer.js';
import { DownloadCache } from './download.js';
import { portHolder, portLease, readPhones } from './phones.js';
import type { SeenPhone } from './phones.js';
import { storeRecord } from './records.js';
import { messageOf } from './seams.js';
import type { SystemsContext } from './seams.js';
import { unpackFile, unpackTogether } from './unpack.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;

const LIMITS = {
    command: 30 * SECOND,
    /** Only a program that hangs reaches this: 3 GB take some minutes. */
    write: 60 * MINUTE,
    leave: 30 * SECOND,
    /** A phone takes about 12 s to show its bootloader. */
    bootloader: 90 * SECOND,
    recovery: 5 * MINUTE,
    /** The person looks for a button, or reads first. */
    person: 20 * MINUTE,
    /** How long a phone is watched for falling back into its bootloader. */
    fallback: 20 * SECOND,
    /** The same after a recovery that restarts by itself: it has to finish and to come back first. */
    recoveryFallback: 90 * SECOND,
    poll: SECOND,
} as const;

type Link = PhoneFacts['link'];
const BOOTLOADER: readonly Link[] = ['fastboot', 'fastbootd'];
const RECOVERY: readonly Link[] = ['recovery', 'sideload'];

/** The run stopped by a rule, not by a broken step. Before the first write it is thrown as it is. */
class Refusal extends InstallError {}

/** The same message as a refusal. */
function refuseWith(check: () => void): void {
    try {
        check();
    } catch (error) {
        throw new Refusal(messageOf(error));
    }
}

/** `requireReady`, with the words that help when the phone is only not recognised. */
function requirePhone(
    plan: InstallPlan,
    { facts, problem }: SeenPhone,
    match: Match,
    hint = recognitionHint(),
): void {
    if (problem !== undefined) throw new Refusal(problem);
    try {
        requireReady(plan, match, facts);
    } catch (error) {
        const lost = match.kind !== 'exact' && BOOTLOADER.includes(facts.link);
        throw new Refusal(lost ? `${messageOf(error)}. ${hint}` : messageOf(error));
    }
}

const cancelled = (): Refusal => new Refusal(_('cancelled; nothing was written to the phone'));

/** What a program said last. */
function lastWords({ stderr, stdout }: ProgramResult): string {
    const rows = `${stdout}\n${stderr}`.split(/[\r\n]+/).filter((row) => row.trim() !== '');
    return rows.slice(-6).join('\n');
}

/**
 * adb loses some recoveries at the end of a sideload, often at 47%, although
 * the install went on and worked. The LineageOS guides name these messages:
 * the recovery reads each block once and closes the connection.
 */
const LOST_RECOVERY = /failed to read command: (?:Success|No error|Undefined error: 0)/;

/** What AOSP recoveries write into their log after `Apply update from ADB`. */
const SIDELOAD_RESULT = /Install from ADB completed with status (\d+)/g;

/** The path of the order for the recovery; no file of a release can have this role. */
const ORDER = '/order';

class InstallRun {
    /** The socket under both its names: a USB 3 phone changes the bus with its mode. */
    private readonly ports: ReadonlySet<string>;
    private readonly serials: { fastboot?: string; adb?: string } = {};
    private readonly texts: string[];
    private readonly english: string[];
    private readonly results: InstallRecord['steps'][number][] = [];
    private wrote = false;
    /** The next writes are for the install screen, not for the bootloader. */
    private needsScreen = false;
    /** The phone as it was when its own system or recovery named it; nothing learns from a phone after a write. */
    private known: KnownPhone | undefined;
    /**
     * Sideloads since the bench started the recovery, whose log starts empty. After a
     * restart by hand the number is too high, and the log then proves nothing.
     */
    private sideloads = 0;

    constructor(
        private readonly context: SystemsContext,
        private readonly plan: InstallPlan,
        private readonly options: InstallOptions,
        private readonly paths: ReadonlyMap<string, string>,
        /** The phone as it was before the download: only this one gets the install. */
        chosen: SeenPhone,
    ) {
        const peer = peerPort(options.port, context.sysfsRoot);
        this.ports = new Set([options.port, ...(peer === undefined ? [] : [peer])]);
        this.texts = plan.steps.map(stepText);
        this.english = inEnglish(() => plan.steps.map(stepText));
        this.remember(chosen);
        this.requireSame(chosen);
    }

    /** What must stay out of a report. */
    private get secrets(): string[] {
        const { fastboot, adb } = this.serials;
        return [...new Set([fastboot, adb].filter((one): one is string => !!one))];
    }

    async run(): Promise<StoredRecord> {
        const startedAt = new Date().toISOString();
        const { plan, context } = this;
        this.ready(await this.phoneNow());
        let error: string | undefined;
        for (const [index, step] of plan.steps.entries()) {
            const text = this.texts[index] as string;
            const began = context.clock.now();
            const finish = (result: 'done' | 'failed'): void => {
                this.results.push({ text, result, seconds: (context.clock.now() - began) / SECOND });
            };
            try {
                this.checkCancelled();
                this.emit({ kind: 'step', index, text });
                await this.step(step, index);
                finish('done');
                this.emit({ kind: 'step-done', index });
            } catch (caught) {
                if (!this.wrote && caught instanceof Refusal) throw caught;
                finish('failed');
                error = cleanText(messageOf(caught), [...this.secrets, context.cacheRoot]);
                break;
            }
        }
        const failedStep = error === undefined ? undefined : this.results.length;
        const { release } = plan;
        const record: InstallRecord = {
            planId: plan.id,
            system: release.system,
            codename: plan.model.codename,
            version: release.version,
            channel: release.channel,
            ...(release.variant !== undefined && { variant: release.variant }),
            startedAt,
            result: error === undefined ? 'done' : 'failed',
            ...(failedStep !== undefined && { failedStep }),
            steps: [
                ...this.results,
                ...this.texts
                    .slice(this.results.length)
                    .map((text) => ({ text, result: 'skipped' as const, seconds: 0 })),
            ].map((step, index) => ({ ...step, english: this.english[index] as string })),
            ...(error !== undefined && { error }),
            tools: await this.tools(),
        };
        const stamp = startedAt.replace(/\D/g, '').slice(0, 17);
        return storeRecord(context, {
            id: `${stamp}-${release.system}-${plan.model.codename}`,
            record,
            secrets: this.secrets,
        });
    }

    private emit(event: InstallEvent): void {
        try {
            this.options.onEvent?.(event);
        } catch {
            // A frontend that fails to draw must not stop a write.
        }
    }

    private checkCancelled(): void {
        if (!this.wrote && this.options.cancelled?.() === true) throw cancelled();
    }

    private async tools(): Promise<Record<string, string>> {
        const version = async (argv: readonly string[]): Promise<string> => {
            const { stdout } = await this.context.run(argv, { timeoutMs: LIMITS.command });
            return (
                /version\s+(\d+\.\d+\.\d+\S*)/i.exec(
                    stdout.split('\n').at(argv[0] === 'adb' ? 1 : 0) ?? '',
                )?.[1] ?? 'unknown'
            );
        };
        const tools: Record<string, string> = { fastboot: await version(['fastboot', '--version']) };
        // Prints its version without starting a server.
        if (this.serials.adb !== undefined) tools.adb = await version(['adb', 'version']);
        return tools;
    }

    /** The phone in the socket of the run, or undefined while it restarts. */
    private async look(): Promise<SeenPhone | undefined> {
        const [phone] = await readPhones(this.context, this.ports);
        if (phone !== undefined) {
            this.requireSame(phone);
            this.remember(phone);
        }
        return phone;
    }

    private remember({ match, facts }: SeenPhone): void {
        if (this.wrote || this.known?.overAdb === true) return;
        this.known = rememberPhone(match, facts, [...this.ports]) ?? this.known;
    }

    /** The install screen of this system, which this run has put on the phone. */
    private isOwnScreen({ facts }: SeenPhone): boolean {
        return this.wrote && facts.installScreen === this.plan.release.system;
    }

    private async phoneNow(): Promise<SeenPhone> {
        const phone = await this.look();
        if (phone === undefined) throw new Refusal(_('the phone is no longer on the cable'));
        return phone;
    }

    /** One serial per program: some phones show another one in the bootloader than in Android. */
    private requireSame(phone: SeenPhone): void {
        const { facts } = phone;
        // An install screen has a serial of its own; `matchAgain` says what stands for it.
        if (this.isOwnScreen(phone)) return;
        if (facts.serial === undefined || facts.link === 'usb') return;
        const way = BOOTLOADER.includes(facts.link) ? 'fastboot' : 'adb';
        const before = this.serials[way];
        if (before !== undefined && before !== facts.serial) {
            throw new Refusal(_('another phone is on the cable now; the bench does not write to it'));
        }
        this.serials[way] = facts.serial;
    }

    private ready(phone: SeenPhone): void {
        if (this.needsScreen && !this.isOwnScreen(phone)) {
            throw new Refusal(
                _('the phone is not in the install screen of the new system; the bench does not write to it'),
            );
        }
        // The bootloader speaks fastboot too, and takes the images of the other half of the plan.
        if (!this.needsScreen && phone.facts.installScreen !== undefined) {
            throw new Refusal(
                _(
                    'the phone shows an install screen instead of its bootloader; the bench does not write to it',
                ),
            );
        }
        if (!this.wrote) refuseWith(() => requireSlot(this.plan, phone.facts));
        const again = { ...phone, ...(this.wrote && { startedScreen: this.plan.release.system }) };
        // Android was asked already: to start it again would lead here again.
        const hint =
            this.known?.overAdb === true
                ? _(
                      'The bootloader does not say which model this is, and its serial number or port does not prove that it is the phone from before. The bench cannot install on such a phone.',
                  )
                : undefined;
        requirePhone(this.plan, phone, matchAgain(this.known, again, this.context.models), hint);
        if (!this.wrote) this.requireOneSerial();
    }

    /** A second phone of the same model looks just like one whose bootloader has its own serial. */
    private requireOneSerial(): void {
        const { adb, fastboot } = this.serials;
        if (adb === undefined || fastboot === undefined || adb === fastboot) return;
        throw new Refusal(
            _(
                'the serial number in the bootloader is not the one Android had, so this may be another phone. If it is the right one, start the install again from here.',
            ),
        );
    }

    /** Waits until `wanted` says yes to what is in the socket. */
    private async wait(
        limitMs: number,
        wanted: (phone: SeenPhone | undefined) => boolean,
        message: string,
    ): Promise<SeenPhone | undefined> {
        const { clock } = this.context;
        const end = clock.now() + limitMs;
        for (;;) {
            this.checkCancelled();
            const phone = await this.look();
            if (wanted(phone)) return phone;
            if (clock.now() >= end) {
                throw new InstallError(
                    phone?.problem === undefined ? message : `${message} (${phone.problem})`,
                );
            }
            await clock.sleep(LIMITS.poll);
        }
    }

    private async waitForLink(links: readonly Link[], limitMs: number, message: string): Promise<SeenPhone> {
        const there = (phone: SeenPhone | undefined): boolean =>
            phone !== undefined && phone.problem === undefined && links.includes(phone.facts.link);
        return (await this.wait(limitMs, there, message)) as SeenPhone;
    }

    private async step(step: InstallStep, index: number): Promise<void> {
        switch (step.kind) {
            case 'flash':
                await this.fastbootWrite([
                    ...(step.slot === 'all' ? ['--slot=all'] : []),
                    ...(step.flags ?? []),
                    'flash',
                    step.partition,
                    this.path(step.file),
                ]);
                return;
            case 'erase':
                await this.fastbootWrite(['erase', step.partition]);
                return;
            case 'boot': {
                const phone = await this.bootloader();
                this.checkCancelled();
                await this.command(['fastboot', '-s', phone.target, 'boot', this.path(step.file)]);
                await this.waitUntilGone(phone);
                return;
            }
            case 'reboot':
                await this.reboot(step.to);
                return;
            case 'sideload':
                await this.sideload(this.path(step.file), step.restarts === true);
                return;
            case 'person':
                await this.person(step, index);
        }
    }

    private path(role: string): string {
        const path = this.paths.get(role);
        if (path === undefined) throw new InstallError(fmt(_('the file {file} is missing'), { file: role }));
        return path;
    }

    private async bootloader(): Promise<SeenPhone> {
        const phone = await this.waitForLink(
            BOOTLOADER,
            LIMITS.bootloader,
            _('the phone is not in its bootloader'),
        );
        this.ready(phone);
        return phone;
    }

    private async fastbootWrite(args: readonly string[]): Promise<void> {
        const phone = await this.bootloader();
        this.checkCancelled();
        this.wrote = true;
        await this.command(['fastboot', '-s', phone.target, ...args]);
    }

    /** Runs a command that must not be cut off, and fails with its last words. */
    private async command(argv: readonly string[]): Promise<void> {
        const result = await this.context.run(argv, { timeoutMs: LIMITS.write, ownSession: true });
        if (!result.ok) throw new InstallError(lastWords(result) || _('the phone refused the command'));
    }

    /** Waits until the phone left the bus or came back: a restart gives it a new address. */
    private async waitUntilGone(before: SeenPhone, words = ''): Promise<void> {
        await this.wait(
            LIMITS.leave,
            (phone) => phone === undefined || phone.port !== before.port || phone.address !== before.address,
            words || _('the phone did not restart'),
        );
    }

    private async reboot(to: 'bootloader' | 'recovery' | 'sideload' | 'system'): Promise<void> {
        // Not `reboot recovery`: some bootloaders write that into the same place and lose the order.
        if (to === 'sideload') await this.fastbootWrite(['flash', 'misc', this.path(ORDER)]);
        const phone = (await this.wait(
            LIMITS.bootloader,
            (seen) => seen !== undefined && seen.facts.link !== 'usb' && seen.problem === undefined,
            _('the phone does not take commands'),
        )) as SeenPhone;
        const target = to === 'system' || to === 'sideload' ? [] : [to];
        const options = { timeoutMs: LIMITS.command, ownSession: true };
        const result = BOOTLOADER.includes(phone.facts.link)
            ? await this.context.run(['fastboot', '-s', phone.target, 'reboot', ...target], options)
            : await this.context.adb.run(['-s', phone.target, 'reboot', ...target], options);
        // The exit status says little: the phone may leave before it answers. Its restart counts.
        await this.waitUntilGone(phone, result.ok ? '' : lastWords(result));
        this.sideloads = 0;
        this.needsScreen = false;
        if (to === 'bootloader') {
            await this.waitForLink(
                BOOTLOADER,
                LIMITS.bootloader,
                _('the phone did not come back in its bootloader'),
            );
        } else if (to === 'recovery' || to === 'sideload') {
            await this.waitForLink(
                to === 'sideload' ? ['sideload'] : RECOVERY,
                LIMITS.recovery,
                _('the phone did not come back in its recovery'),
            );
        } else await this.watchStart();
    }

    /** A system that cannot start often lands in the bootloader again. Nothing more can be seen from here. */
    private async watchStart(): Promise<void> {
        const { clock } = this.context;
        const end = clock.now() + LIMITS.fallback;
        while (clock.now() < end) {
            await clock.sleep(LIMITS.poll);
            const phone = await this.look();
            if (phone !== undefined && this.isOwnScreen(phone)) return;
            if (phone !== undefined && phone.facts.link === 'fastboot') {
                throw new InstallError(_('the phone came back into its bootloader instead of the system'));
            }
        }
    }

    /**
     * A recovery with an order restarts after a failure too, and its log is out of reach. So what counts
     * is that the phone does not end up in the bootloader or a recovery. The new system does not speak adb.
     */
    private async watchRecovery(sent: SeenPhone): Promise<void> {
        const { clock } = this.context;
        await this.wait(
            LIMITS.recovery,
            (phone) => phone?.facts.link !== 'sideload' || phone.address !== sent.address,
            _('the recovery did not finish; read its screen'),
        );
        const end = clock.now() + LIMITS.recoveryFallback;
        let last: SeenPhone | undefined;
        while (clock.now() < end) {
            await clock.sleep(LIMITS.poll);
            last = await this.look();
            if (last !== undefined && BOOTLOADER.includes(last.facts.link)) break;
        }
        if (last === undefined || last.facts.link === 'usb') return;
        throw new InstallError(
            BOOTLOADER.includes(last.facts.link)
                ? _('the phone came back into its bootloader instead of the system')
                : _('the phone is still in its recovery instead of the system; read its screen'),
        );
    }

    private async sideload(path: string, restarts: boolean): Promise<void> {
        const phone = await this.waitForLink(
            ['sideload'],
            LIMITS.recovery,
            _(
                'the recovery does not wait for a file. Choose "Apply update" and "Apply from ADB" on the phone.',
            ),
        );
        this.ready(phone);
        this.checkCancelled();
        this.wrote = true;
        this.sideloads += 1;
        const result = await this.context.adb.run(['-s', phone.target, 'sideload', path], {
            timeoutMs: LIMITS.write,
            ownSession: true,
        });
        const words = lastWords(result);
        if (!result.ok && !LOST_RECOVERY.test(words)) {
            throw new InstallError(words || _('the recovery refused the file'));
        }
        if (restarts) return this.watchRecovery(phone);
        const status = await this.sideloadStatus();
        if (status !== undefined && status !== 0) {
            throw new InstallError(
                fmt(_('the recovery reports status {status} for the install'), { status }),
            );
        }
        if (!result.ok && status === undefined) {
            throw new InstallError(
                `${words}\n${_(
                    'Some recoveries end the transfer like this although the install worked, but the bench cannot see that. Read the screen of the phone: with "status 0" or without an error message, restart it into the system by hand.',
                )}`,
            );
        }
    }

    /** What the recovery noted about the last sideload; undefined when it gives no shell or another log. */
    private async sideloadStatus(): Promise<number | undefined> {
        const { clock, adb } = this.context;
        for (let tries = 0; tries < 5; tries += 1) {
            const phone = await this.look();
            if (phone?.facts.link === 'recovery' && phone.problem === undefined) {
                const { stdout } = await adb.run(['-s', phone.target, 'shell', 'cat', '/tmp/recovery.log'], {
                    timeoutMs: LIMITS.command,
                });
                const results = [...stdout.matchAll(SIDELOAD_RESULT)];
                // With fewer results than files, the last one belongs to an earlier file.
                if (results.length >= this.sideloads) return Number(results.at(-1)?.[1]);
            }
            await clock.sleep(LIMITS.poll);
        }
        return undefined;
    }

    private async person(step: InstallStep & { readonly kind: 'person' }, index: number): Promise<void> {
        const { until } = step;
        this.emit({ kind: 'person', index, text: this.texts[index] as string, waits: until !== undefined });
        if (until === 'installScreen') {
            await this.wait(
                LIMITS.person,
                (phone) => phone !== undefined && this.isOwnScreen(phone),
                _('the install screen of the new system did not appear'),
            );
            this.needsScreen = true;
        } else if (until !== undefined) {
            await this.waitForLink(
                [until],
                LIMITS.person,
                fmt(_('the phone did not show up in this mode: {mode}'), { mode: until }),
            );
        } else {
            let done = false;
            const answer = (this.options.personDone?.(index) ?? Promise.resolve()).then(() => {
                done = true;
            });
            while (!done) {
                this.checkCancelled();
                try {
                    await Promise.race([answer, this.context.clock.sleep(LIMITS.poll)]);
                } catch (error) {
                    // The person says no. Before the first write there is nothing to record.
                    throw this.wrote ? error : new Refusal(messageOf(error));
                }
            }
        }
    }
}

/** A directory for the unpacked images of this run. Those of runs that died are removed. */
function workDirectory(context: SystemsContext): string {
    const root = join(context.cacheRoot, 'work');
    mkdirSync(root, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(root)) {
        if (!pidAlive(Number(name.split('-')[0]))) rmSync(join(root, name), { recursive: true, force: true });
    }
    const own = join(root, `${process.pid}-${GLib.uuid_string_random()}`);
    mkdirSync(own, { mode: 0o700 });
    return own;
}

/** Downloads, checks and unpacks everything. The answer has the path of each role. */
async function prepareFiles(
    context: SystemsContext,
    plan: InstallPlan,
    options: InstallOptions,
    directory: string,
): Promise<Map<string, string>> {
    const { files } = plan.release;
    const onEvent = options.onEvent ?? (() => undefined);
    const checkCancelled = (): void => {
        if (options.cancelled?.() === true) throw cancelled();
    };
    const paths = await new DownloadCache(context, { onEvent, checkCancelled }).fetchAll(files, directory);
    for (const [index, file] of files.entries()) {
        if (file.unpack === undefined || file.unpack.kind === 'tar.gz') continue;
        checkCancelled();
        onEvent({ kind: 'unpack', file: file.name });
        const output = join(directory, `${index}.img`);
        await unpackFile(context, file, paths.get(file.role) as string, output);
        paths.set(file.role, output);
    }
    // Members of one archive come together: each run of tar would read all of it again.
    const archives = new Map<string, ImageFile[]>();
    for (const file of files) {
        if (file.unpack?.kind !== 'tar.gz') continue;
        const archive = paths.get(file.role) as string;
        archives.set(archive, [...(archives.get(archive) ?? []), file]);
    }
    for (const [archive, members] of archives) {
        checkCancelled();
        onEvent({ kind: 'unpack', file: (members[0] as ImageFile).name });
        for (const [role, path] of await unpackTogether(context, members, archive, directory)) {
            paths.set(role, path);
        }
    }
    if (plan.steps.some((step) => step.kind === 'reboot' && step.to === 'sideload')) {
        const order = join(directory, 'order.img');
        writeFileSync(order, sideloadOrder());
        paths.set(ORDER, order);
    }
    checkCancelled();
    return paths;
}

/**
 * The name other tools lease this phone by. The Xiaomi tools have their own for
 * the Mi 10T Pro: codename `apollon`, although its bootloader answers `apollo`.
 */
const modelLease = (codename: string): string => (codename === 'apollon' ? LEASE_ID : codename);

/**
 * Saves what exists only in this phone, when it lets the bench and there is no backup yet.
 * It is no condition for the install, which leaves these partitions alone.
 */
async function backUpFirst(
    context: SystemsContext,
    phone: SeenPhone,
    { onEvent, cancelled: asked }: InstallOptions,
): Promise<void> {
    if (!canAsk(phone) || isBackedUp(context, phone.facts.serial)) return;
    const checkCancelled = (): void => {
        if (asked?.() === true) throw cancelled();
    };
    try {
        const { path } = await saveUnique(context, phone, {
            onPart: (partition) => onEvent?.({ kind: 'backup', partition }),
            checkCancelled,
        });
        onEvent?.({ kind: 'backup-done', path });
    } catch (error) {
        checkCancelled();
        onEvent?.({ kind: 'backup-done', problem: messageOf(error) });
    }
}

/** See `SystemsBackend.install`. */
export async function installSystem(
    context: SystemsContext,
    plan: InstallPlan,
    options: InstallOptions,
): Promise<StoredRecord> {
    requireConfirmation(plan, options.port, options.confirm);
    // The plan may come from another process or an older build.
    checkSteps(plan.release, plan.steps);
    const { steps } = plan;
    if (
        options.personDone === undefined &&
        steps.some((step) => step.kind === 'person' && step.until === undefined)
    ) {
        throw new UsageError(_('this install needs a person who confirms a step; run it at a terminal'));
    }
    const { problem } = readComputer(context.classRoot);
    if (problem !== undefined) throw new InstallError(problem);
    const holder = portHolder(context, options.port);
    if (holder !== null) {
        throw new LeaseBusy(fmt(_('another run uses the phone: {holder}'), { holder }));
    }
    const [phone] = await readPhones(context, new Set([options.port]));
    if (phone === undefined) {
        throw new InstallError(fmt(_('there is no phone at the USB port {port}'), { port: options.port }));
    }
    requirePhone(plan, phone, phone.match);
    // `planInstall` adds the restart, but this plan was made while the phone was in its bootloader.
    if (firstBootloaderStep(steps) !== -1 && !BOOTLOADER.includes(phone.facts.link)) {
        throw new InstallError(
            _(
                'the plan was made for a phone in its bootloader, and the phone is not there now; make the plan again',
            ),
        );
    }

    const directory = workDirectory(context);
    try {
        return await keepAwake(context, _('A system is being installed on a phone'), async () => {
            const paths = await prepareFiles(context, plan, options, directory);
            const purpose = `phone-bench system-install ${plan.release.system}`;
            return context.adb.session(() =>
                context.lease(modelLease(plan.model.codename), purpose, () =>
                    context.lease(portLease(options.port), purpose, async () => {
                        await backUpFirst(context, phone, options);
                        options.onEvent?.({ kind: 'ready' });
                        return new InstallRun(context, plan, options, paths, phone).run();
                    }),
                ),
            );
        });
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}
