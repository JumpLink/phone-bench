// The restart of a phone into another mode, as an install and a try of a boot image share it.
//
// The caller says how to look at its phone: an install compares each look with the phone it began with.

import {
    InstallError,
    LeaseBusy,
    _,
    fmt,
    matchAgain,
    rememberPhone,
    requireModel,
    requireUnlocked,
} from '@phone-bench/core';
import type { PhoneFacts, PhoneModel } from '@phone-bench/core';

import type { ProgramResult } from '../program.js';
import { peerPort } from '../sysfs-usb.js';
import { LEASE_ID } from '../xiaomi/fastboot.js';
import { portHolder, portLease } from './phones.js';
import type { SeenPhone } from './phones.js';
import type { SystemsContext } from './seams.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;

export const COMMAND_MS = 30 * SECOND;
/** Only a program that hangs reaches this: 3 GB take some minutes. */
export const WRITE_MS = 60 * MINUTE;
const LEAVE_MS = 30 * SECOND;
/** A phone takes about 12 s to show its bootloader. */
export const BOOTLOADER_MS = 90 * SECOND;
export const POLL_MS = SECOND;

export type Link = PhoneFacts['link'];
export const BOOTLOADER: readonly Link[] = ['fastboot', 'fastbootd'];

/** A phone the caller follows over its restarts. */
export interface Followed {
    readonly context: SystemsContext;
    /** The phone in the socket, or undefined while it restarts. Throws when it is another one. */
    readonly look: () => Promise<SeenPhone | undefined>;
    /** Throws to stop between two looks. */
    readonly checkCancelled?: () => void;
}

/** What a program said last. */
export function lastWords({ stderr, stdout }: ProgramResult): string {
    const rows = `${stdout}\n${stderr}`.split(/[\r\n]+/).filter((row) => row.trim() !== '');
    return rows.slice(-6).join('\n');
}

/** The socket under both its names: a USB 3 phone changes the bus with its mode. */
export function socketPorts(context: SystemsContext, port: string): ReadonlySet<string> {
    const peer = peerPort(port, context.sysfsRoot);
    return new Set([port, ...(peer === undefined ? [] : [peer])]);
}

/** Refuses a phone that another run holds. */
export function requireFree(context: SystemsContext, port: string): void {
    const holder = portHolder(context, port);
    if (holder !== null) throw new LeaseBusy(fmt(_('another run uses the phone: {holder}'), { holder }));
}

/**
 * The name other tools lease this phone by. The Xiaomi tools have their own for
 * the Mi 10T Pro: codename `apollon`, although its bootloader answers `apollo`.
 */
const modelLease = (codename: string): string => (codename === 'apollon' ? LEASE_ID : codename);

/** Holds the leases of the model and of the port, inside a session of adb. */
export const withModel = <T>(
    context: SystemsContext,
    { codename, port }: { readonly codename: string; readonly port: string },
    purpose: string,
    work: () => Promise<T>,
): Promise<T> =>
    context.adb.session(() =>
        context.lease(modelLease(codename), purpose, () => context.lease(portLease(port), purpose, work)),
    );

/** Waits until `wanted` says yes to what is in the socket. */
export async function waitForPhone(
    { context: { clock }, look, checkCancelled }: Followed,
    limitMs: number,
    wanted: (phone: SeenPhone | undefined) => boolean,
    message: string,
): Promise<SeenPhone | undefined> {
    const end = clock.now() + limitMs;
    for (;;) {
        checkCancelled?.();
        const phone = await look();
        if (wanted(phone)) return phone;
        if (clock.now() >= end) {
            throw new InstallError(phone?.problem === undefined ? message : `${message} (${phone.problem})`);
        }
        await clock.sleep(POLL_MS);
    }
}

export async function waitForLink(
    followed: Followed,
    links: readonly Link[],
    limitMs: number,
    message: string,
): Promise<SeenPhone> {
    const there = (phone: SeenPhone | undefined): boolean =>
        phone !== undefined && phone.problem === undefined && links.includes(phone.facts.link);
    return (await waitForPhone(followed, limitMs, there, message)) as SeenPhone;
}

/** Waits until the phone left the bus or came back: a restart gives it a new address. */
export async function waitUntilGone(followed: Followed, before: SeenPhone, words = ''): Promise<void> {
    await waitForPhone(
        followed,
        LEAVE_MS,
        (phone) => phone === undefined || phone.port !== before.port || phone.address !== before.address,
        words || _('the phone did not restart'),
    );
}

/** Runs a command that must not be cut off. */
export const runUncut = (context: SystemsContext, argv: readonly string[]): Promise<ProgramResult> =>
    context.run(argv, { timeoutMs: WRITE_MS, ownSession: true });

/** Restarts the phone and waits until it is gone. Without `to` it starts its system. */
export async function sendRestart(followed: Followed, to?: 'bootloader' | 'recovery'): Promise<void> {
    const { context } = followed;
    const phone = (await waitForPhone(
        followed,
        BOOTLOADER_MS,
        (seen) => seen !== undefined && seen.facts.link !== 'usb' && seen.problem === undefined,
        _('the phone does not take commands'),
    )) as SeenPhone;
    const target = to === undefined ? [] : [to];
    const options = { timeoutMs: COMMAND_MS, ownSession: true };
    const result = BOOTLOADER.includes(phone.facts.link)
        ? await context.run(['fastboot', '-s', phone.target, 'reboot', ...target], options)
        : await context.adb.run(['-s', phone.target, 'reboot', ...target], options);
    // The exit status says little: the phone may leave before it answers. Its restart counts.
    await waitUntilGone(followed, phone, result.ok ? '' : lastWords(result));
}

/** Waits for the bootloader after `sendRestart`. */
export const awaitBootloader = (
    followed: Followed,
    links: readonly Link[] = BOOTLOADER,
): Promise<SeenPhone> =>
    waitForLink(followed, links, BOOTLOADER_MS, _('the phone did not come back in its bootloader'));

/** The phone of a plan as it is now, or a refusal. */
export async function plannedPhone({ look }: Followed, model: PhoneModel): Promise<SeenPhone> {
    const phone = await look();
    if (phone === undefined) throw new InstallError(_('the phone is no longer on the cable'));
    if (phone.problem !== undefined) throw new InstallError(phone.problem);
    requireModel(model, phone.match);
    requireUnlocked(phone.facts);
    return phone;
}

/**
 * The same phone in its bootloader, unlocked, where an image can be started from memory. The fastboot of
 * a recovery cannot do that. `restarting` runs before a restart.
 */
export async function plannedBootloader(
    followed: Followed,
    model: PhoneModel,
    first: SeenPhone,
    ports: ReadonlySet<string>,
    restarting?: () => void,
): Promise<SeenPhone> {
    const { context } = followed;
    let phone = first;
    if (first.facts.link !== 'fastboot') {
        restarting?.();
        await sendRestart(followed, 'bootloader');
        phone = await awaitBootloader(followed, ['fastboot']);
    }
    if (phone.facts.installScreen !== undefined) {
        throw new InstallError(
            _('the phone shows an install screen instead of its bootloader; the bench does not write to it'),
        );
    }
    const known = rememberPhone(first.match, first.facts, [...ports]);
    requireModel(model, matchAgain(known, phone, context.models));
    requireUnlocked(phone.facts);
    requireSameSerial(first, phone);
    return phone;
}

/** A second phone of the same model looks just like one whose bootloader has its own serial. */
export function requireSameSerial({ facts: { serial } }: SeenPhone, { facts }: SeenPhone): void {
    if (serial === undefined || facts.serial === undefined || serial === facts.serial) return;
    throw new InstallError(
        _(
            'the serial number in the bootloader is not the one Android had, so this may be another phone. If it is the right one, run the command again from here.',
        ),
    );
}
