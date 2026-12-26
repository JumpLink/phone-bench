// Starts a boot image once from memory and says what happened.
//
// THE BENCH WRITES NOTHING to the phone, but the image can. So everything that can be known is checked
// first, and the phone is compared again in its bootloader, right before the image goes to it.
//
// THE WATCH reads the socket of the phone in sysfs, which works for every gadget. Only a device that
// speaks adb or fastboot is asked who it is.

import { copyFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import {
    InstallError,
    UsageError,
    _,
    cleanText,
    fmt,
    kernelLine,
    matchAgain,
    rememberPhone,
    requireModel,
    requireStartable,
    requireTryConfirmation,
    requireUnlocked,
    tryHint,
    tryResult,
    usbChange,
    usbMode,
} from '@phone-bench/core';
import type { BootTry, PhoneModel, SocketDevice, TryEnd, TryPlan, UsbEvent } from '@phone-bench/core';

import { listUsb } from '../sysfs-usb.js';
import type { DetectedPhone, StoredTry, TryOptions } from './api.js';
import { isBackedUp } from './backup.js';
import { checkBoot } from './boot-check.js';
import { listCaptures } from './capture.js';
import { Sha256, hashInto } from './files.js';
import { laterHint, runningKernel, storeTry, tryKeptLogs } from './kept-log.js';
import { stampId } from './partitions.js';
import { readPhones } from './phones.js';
import type { SeenPhone } from './phones.js';
import { workDirectory } from './prepare.js';
import {
    BOOTLOADER,
    POLL_MS,
    awaitBootloader,
    lastWords,
    requireFree,
    runUncut,
    sendRestart,
    socketPorts,
    withModel,
} from './restart.js';
import type { SystemsContext } from './seams.js';

const SECOND = 1000;
export const TRY_SECONDS = 60;
const FEWEST_SECONDS = 5;
const MOST_SECONDS = 600;

const sha256Of = async (path: string): Promise<string> => (await hashInto(new Sha256(), path)).hex();

export function requireTrySeconds(seconds: number): void {
    if (!Number.isInteger(seconds) || seconds < FEWEST_SECONDS || seconds > MOST_SECONDS) {
        throw new UsageError(
            fmt(_('watch the phone for {least} to {most} seconds'), {
                least: FEWEST_SECONDS,
                most: MOST_SECONDS,
            }),
        );
    }
}

/** The newest capture of this model that came from a phone, not from a download. */
function captureOf(context: SystemsContext, codename: string) {
    const found = listCaptures(context).find(
        ({ capture }) =>
            capture.kind !== 'linux' && capture.codename === codename && capture.facts.length > 0,
    );
    if (found !== undefined) return found;
    throw new InstallError(
        fmt(
            _('there is no capture of a {codename} to check the image against; make one with system-capture'),
            {
                codename,
            },
        ),
    );
}

/** See `SystemsBackend.planTry`. */
export async function planTry(
    context: SystemsContext,
    model: PhoneModel,
    { port, facts, problem }: DetectedPhone,
    file: string,
): Promise<TryPlan> {
    const image = resolve(file);
    const stored = captureOf(context, model.codename);
    const { findings } = checkBoot(image, stored);
    requireStartable(findings);
    if (problem !== undefined) throw new InstallError(problem);
    requireUnlocked(facts);
    return {
        model,
        port,
        image,
        sha256: await sha256Of(image),
        capture: stored.id,
        findings,
        backedUp: facts.backedUp === true || isBackedUp(context, facts.serial),
    };
}

class TryRun {
    private readonly ports: ReadonlySet<string>;
    /** What must stay out of the record. */
    private readonly secrets = new Set<string>();
    private readonly usb: UsbEvent[] = [];
    /** The kernel of the installed system; an Android with another one runs from the image. */
    private usual: string | undefined;
    private serial: string | undefined;
    /** The answer of the Android at one address; it is asked once. */
    private asked: { readonly place: string; readonly kernel: string | undefined } | undefined;

    constructor(
        private readonly context: SystemsContext,
        private readonly plan: TryPlan,
        /** The private copy that was compared with the plan. */
        private readonly image: string,
        private readonly seconds: number,
        private readonly options: TryOptions,
    ) {
        this.ports = socketPorts(context, plan.port);
    }

    async run(): Promise<StoredTry<BootTry>> {
        const { context, plan, options } = this;
        const phone = await this.bootloader();
        const before = this.socket();
        options.onEvent?.({ kind: 'start' });
        const answer = await runUncut(context, ['fastboot', '-s', phone.target, 'boot', this.image]);
        const said = this.clean(lastWords(answer));
        const refused = !answer.ok && /\bremote\b/i.test(said);
        if (!answer.ok && !refused) {
            // Some phones leave before they answer. One that stays did not get the image.
            await context.clock.sleep(POLL_MS);
            if (this.socket()?.place === before?.place) {
                throw new InstallError(said || _('the phone refused the command'));
            }
        }
        const { createdAt, id } = stampId(plan.model.codename);
        return storeTry(context, id, async (directory) => {
            const { end, android } = refused ? { end: 'bootloader' as const } : await this.watch(before);
            const result = refused ? 'refused' : tryResult(end, this.usb);
            if (android !== undefined) options.onEvent?.({ kind: 'log' });
            const kept =
                android === undefined
                    ? { logs: [], notes: result === 'refused' ? [] : [laterHint()] }
                    : await tryKeptLogs(context, android, directory, {
                          ...(this.usual !== undefined && { usual: this.usual }),
                          secrets: [...this.secrets],
                          tried: true,
                      });
            const record: BootTry = {
                codename: plan.model.codename,
                createdAt,
                image: basename(plan.image),
                sha256: plan.sha256,
                capture: plan.capture,
                result,
                ...(refused && { said }),
                seconds: this.seconds,
                usb: this.usb,
                findings: plan.findings,
                logs: kept.logs,
                notes: [tryHint(result), ...kept.notes],
            };
            return { record, keep: true };
        });
    }

    private clean(text: string): string {
        return cleanText(text.split(this.image).join(basename(this.image)), [...this.secrets]);
    }

    private async look(): Promise<SeenPhone | undefined> {
        const [phone] = await readPhones(this.context, this.ports);
        for (const secret of [phone?.facts.serial, phone?.target]) if (secret) this.secrets.add(secret);
        return phone;
    }

    /** The phone of the plan in its bootloader, unlocked. Restarts it when it is somewhere else. */
    private async bootloader(): Promise<SeenPhone> {
        const { context, plan, options } = this;
        const first = await this.look();
        if (first === undefined) throw new InstallError(_('the phone is no longer on the cable'));
        if (first.problem !== undefined) throw new InstallError(first.problem);
        requireModel(plan.model, first.match);
        requireUnlocked(first.facts);
        this.usual = (first.facts.link === 'adb' && (await runningKernel(context, first))) || this.captured();
        let phone = first;
        if (first.facts.link !== 'fastboot') {
            options.onEvent?.({ kind: 'bootloader' });
            const followed = { context, look: () => this.look() };
            await sendRestart(followed, 'bootloader');
            phone = await awaitBootloader(followed, ['fastboot']);
        }
        if (phone.facts.installScreen !== undefined) {
            throw new InstallError(
                _(
                    'the phone shows an install screen instead of its bootloader; the bench does not write to it',
                ),
            );
        }
        const known = rememberPhone(first.match, first.facts, [...this.ports]);
        requireModel(plan.model, matchAgain(known, phone, context.models));
        requireUnlocked(phone.facts);
        const { serial } = first.facts;
        // A second phone of the same model looks just like one whose bootloader has its own serial.
        if (serial !== undefined && phone.facts.serial !== undefined && serial !== phone.facts.serial) {
            throw new InstallError(
                _(
                    'the serial number in the bootloader is not the one Android had, so this may be another phone. If it is the right one, run the command again from here.',
                ),
            );
        }
        this.serial = serial ?? phone.facts.serial;
        return phone;
    }

    /** The kernel the phone ran when it was captured. */
    private captured(): string | undefined {
        const stored = listCaptures(this.context).find(({ id }) => id === this.plan.capture);
        const facts = stored && join(stored.path, 'kernel.txt');
        return facts !== undefined && existsSync(facts) ? kernelLine(readFileSync(facts, 'utf8')) : undefined;
    }

    private socket(): SocketDevice | undefined {
        const device = listUsb(this.context.sysfsRoot).find(({ name }) => this.ports.has(name));
        return device && { ...device, place: `${device.name}/${device.address}` };
    }

    /** Follows the socket until the time is up, the bootloader is back or Android can be asked for its log. */
    private async watch(
        before: SocketDevice | undefined,
    ): Promise<{ readonly end: TryEnd; readonly android?: SeenPhone }> {
        const { clock } = this.context;
        const start = clock.now();
        let last = before;
        for (;;) {
            const now = this.socket();
            const passed = clock.now() - start;
            const event = usbChange(last, now, Math.round(passed / 100) / 10, [...this.secrets]);
            if (event !== undefined) {
                this.usb.push(event);
                this.options.onEvent?.({ kind: 'usb', event });
            }
            last = now;
            const over = passed >= this.seconds * SECOND;
            // Until the phone has left, its bootloader starts the image and must not be asked.
            const phone = this.usb.length > 0 && now !== undefined ? await this.look() : undefined;
            const end = this.usb.length > 0 ? await this.endOf(before, now, phone) : 'bootloader';
            if (this.usb.length > 0 && end === 'bootloader') return { end };
            if (end === 'android' && phone !== undefined && this.canFetch(phone)) {
                return { end, android: phone };
            }
            if (over) return { end };
            await clock.sleep(POLL_MS);
        }
    }

    private async endOf(
        before: SocketDevice | undefined,
        now: SocketDevice | undefined,
        phone: SeenPhone | undefined,
    ): Promise<TryEnd> {
        if (now === undefined) return 'nothing';
        const mode = usbMode(now)?.id;
        if (mode === 'crashdump' || mode === 'edl' || mode === 'download') return 'crashed';
        if (phone === undefined) return 'system';
        const { link } = phone.facts;
        if (BOOTLOADER.includes(link)) {
            // An image such as lk2nd or U-Boot speaks fastboot too, under a name of its own.
            const same =
                before?.vendorId === now.vendorId &&
                before.productId === now.productId &&
                before.product === now.product;
            return same ? 'bootloader' : 'system';
        }
        if (link === 'usb') return 'android';
        if (link !== 'adb') return 'system';
        if (phone.problem !== undefined || this.usual === undefined) return 'android';
        if (this.asked?.place !== now.place || this.asked.kernel === undefined) {
            this.asked = { place: now.place, kernel: await runningKernel(this.context, phone) };
        }
        const { kernel } = this.asked;
        return kernel === undefined || kernel === this.usual ? 'android' : 'system';
    }

    /** Only the phone that got the image has its log. */
    private canFetch({ facts, problem }: SeenPhone): boolean {
        return problem === undefined && facts.link === 'adb' && facts.serial === this.serial;
    }
}

/** See `SystemsBackend.tryBoot`. */
export async function tryBoot(
    context: SystemsContext,
    plan: TryPlan,
    options: TryOptions,
): Promise<StoredTry<BootTry>> {
    const { seconds = TRY_SECONDS } = options;
    requireTrySeconds(seconds);
    requireTryConfirmation(plan, options.confirm);
    requireFree(context, plan.port);
    const { codename } = plan.model;
    // The phone gets a copy: the file can be built anew while the question is open or the phone restarts.
    const directory = workDirectory(context);
    try {
        const image = join(directory, basename(plan.image));
        if (existsSync(plan.image)) copyFileSync(plan.image, image);
        if (!existsSync(image) || (await sha256Of(image)) !== plan.sha256) {
            throw new InstallError(_('the image changed since it was checked; run the command again'));
        }
        requireStartable(checkBoot(image, captureOf(context, codename)).findings);
        return await withModel(context, { codename, port: plan.port }, 'phone-bench system-try', () =>
            new TryRun(context, plan, image, seconds, options).run(),
        );
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}
