// Which model a phone is, from the names it gives itself.

import { _ } from '../i18n.js';
import type { Match, PhoneFacts, PhoneModel, SystemId } from './types.js';

/** `OnePlus 6T`, `oneplus_6t` and `OnePlus6T` are one name. */
const plain = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Bootloaders that answer the chip or a placeholder: true for many phones, so it names none. */
const SAYS_NOTHING =
    /^(?:sdm|msm|apq|sm|mt|exynos|kona|lahaina|taro|kalama|pineapple|sun|bengal|holi|lito|qcom|generic|android|unknown|fastboot|bootloader|lk2nd|uboot)\d*[a-z]?$/;

/**
 * The model behind the names.
 *
 * Every name that is known has to agree: a phone that answers one model in
 * the bootloader and another in its system is `ambiguous`, never a guess.
 *
 * Two makers can use one name: `apollo` is a Sony codename and what a Xiaomi
 * `apollon` answers in its bootloader. The maker decides then, if only one
 * model of it fits every known name.
 */
export function matchPhone(
    facts: Pick<PhoneFacts, 'names' | 'manufacturer'>,
    models: readonly PhoneModel[],
): Match {
    const found = new Map<string, PhoneModel>();
    const fits: PhoneModel[][] = [];
    for (const name of facts.names.map(plain)) {
        if (name === '' || SAYS_NOTHING.test(name)) continue;
        const named = models.filter((model) =>
            [model.codename, ...model.aliases].some((known) => plain(known) === name),
        );
        if (named.length > 0) fits.push(named);
        for (const model of named) found.set(model.codename, model);
    }
    const [first, ...rest] = found.values();
    if (first === undefined) return { kind: 'unknown', names: facts.names };
    if (rest.length > 0) {
        const maker = plain(facts.manufacturer ?? '');
        const [only, ...others] = [first, ...rest].filter(
            (model) => plain(model.vendor) === maker && fits.every((named) => named.includes(model)),
        );
        if (only !== undefined && others.length === 0) return { kind: 'exact', model: only };
        return { kind: 'ambiguous', models: [first, ...rest] };
    }
    return { kind: 'exact', model: first };
}

/** What a run remembers of its phone from before the first write. */
export interface KnownPhone {
    readonly model: PhoneModel;
    /** The names of the socket: a USB 3 port has one on each of its two buses. */
    readonly ports: readonly string[];
    readonly serial?: string;
    /** The phone's own system or recovery named the model over adb, not the bootloader. */
    readonly overAdb: boolean;
}

/** The phone as it shows up again. */
export interface PhoneAgain {
    readonly facts: PhoneFacts;
    readonly port: string;
    /** The serials of everything on the bus, this phone included. */
    readonly serials: readonly string[];
    /** The system whose install screen this run has started. */
    readonly startedScreen?: SystemId;
}

/** Remembers a phone, or undefined when nothing exact is known about it. */
export function rememberPhone(
    match: Match,
    facts: PhoneFacts,
    ports: readonly string[],
): KnownPhone | undefined {
    if (match.kind !== 'exact') return undefined;
    return {
        model: match.model,
        ports,
        ...(facts.serial !== undefined && { serial: facts.serial }),
        overAdb: facts.link === 'adb' || facts.link === 'recovery' || facts.link === 'sideload',
    };
}

/** Serials that many phones share. */
function isPlaceholder(serial: string): boolean {
    const text = serial.trim().toLowerCase();
    return text === '0123456789abcdef' || text === 'unknown' || /^(.)\1*$/.test(text);
}

/**
 * Who the phone in fastboot is, for a run that knew it before the restart.
 *
 * Many bootloaders name only the chip: `sdm845` on the OnePlus 6 and 6T, or
 * `apollo`, which two makers use. Such a phone keeps the model it named over
 * adb only if everything else says that it is the same one. In every other
 * case the answer is what `matchPhone` makes of the names alone.
 */
export function matchAgain(
    known: KnownPhone | undefined,
    again: PhoneAgain,
    models: readonly PhoneModel[],
): Match {
    const { facts, port, serials } = again;
    const now = matchPhone(facts, models);
    if (now.kind === 'exact' || known === undefined || !known.ports.includes(port)) return now;
    if (facts.link !== 'fastboot' && facts.link !== 'fastbootd') return now;

    const same: Match = { kind: 'exact', model: known.model };
    const names = facts.names.map(plain);
    const fitting = (name: string): string[] =>
        SAYS_NOTHING.test(name)
            ? []
            : models
                  .filter((model) => [model.codename, ...model.aliases].some((one) => plain(one) === name))
                  .map(({ codename }) => codename);
    // Each name on its own: two that disagree are ambiguous together, but no doubt between makers.
    if (names.map(fitting).some((fits) => fits.length > 0 && !fits.includes(known.model.codename)))
        return now;

    // Denial's screen has the kernel release as its serial and the name of the device tree as its
    // product (phonewave, image/initramfs/init). Only a phone this run has written to starts it.
    if (facts.installScreen !== undefined && facts.installScreen === again.startedScreen) return same;

    const silent = (name: string): boolean =>
        name === '' || SAYS_NOTHING.test(name) || fitting(name).length > 0;
    if (names.length === 0 || !names.every(silent)) return now;
    const { serial } = known;
    if (!known.overAdb || serial === undefined || serial === '' || isPlaceholder(serial)) return now;
    const alike = serials.filter((one) => one.toLowerCase() === serial.toLowerCase());
    return facts.serial === serial && alike.length === 1 ? same : now;
}

/** What helps a phone in its bootloader that the bench does not recognise there. */
export const recognitionHint = (): string =>
    _(
        'The bootloader does not say which model this is. Start the Android on the phone and allow USB debugging: the bench recognises the phone there and restarts it into the bootloader by itself.',
    );
