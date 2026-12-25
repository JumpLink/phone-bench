// The key guide of every phone the bench knows: a drawing of its own size, and
// the keys that start it into its bootloader and its recovery.

import { _, fmt } from '../i18n.js';
import type { PhoneModel } from '../systems/types.js';
import { PHONE_KEYS, USUAL_KEYS } from './data/phone-keys.js';
import type { KeyRow } from './data/phone-keys.js';
import { typicalKeys } from './layouts.js';
import { findProfile, keyName } from './profiles.js';
import type { Combo, DeviceProfile, GuideStep, KeyId } from './profiles.js';

const LETTERS: Readonly<Record<string, KeyId>> = {
    U: 'volume-up',
    D: 'volume-down',
    H: 'home',
    B: 'bixby',
    P: 'power',
};

/** A word of `phone-keys.ts`; `dev/phone-keys.py` explains it. */
interface Word {
    readonly keys: readonly KeyId[];
    /** Whether the cable is in before the keys; undefined when it does not matter. */
    readonly cable?: boolean;
    /** The cable goes in while the keys are down. */
    readonly connect: boolean;
    readonly next?: 'menu' | 'again' | 'release';
}

function parse(word: string): Word | undefined {
    const match = /^([+-]?)([UDHBP]+)(c?)(?:>([mar]))?$/.exec(word);
    if (match === null) return undefined;
    const [, cable, letters = '', connect, next] = match;
    return {
        keys: [...letters].map((letter) => LETTERS[letter] as KeyId),
        ...(cable !== '' && { cable: cable === '+' }),
        connect: connect === 'c',
        ...(next !== undefined && {
            next: ({ m: 'menu', a: 'again', r: 'release' } as const)[next as 'm' | 'a' | 'r'],
        }),
    };
}

const together = (keys: readonly KeyId[]): string => keys.map(keyName).join(' + ');

/** Long enough for a phone that is off to show something. */
const HOLD_SECONDS = 12;

const connectCable: GuideStep = { text: () => _('Connect the USB cable.'), hold: [] };

function steps({ keys, cable, connect, next }: Word, recovery: boolean, download: boolean): GuideStep[] {
    const names = () => ({ keys: together(keys) });
    const rest = keys.filter((key) => key !== 'power');
    const made: GuideStep[] = [
        {
            text: () =>
                connect
                    ? fmt(_('Hold {keys} and connect the USB cable. Keep holding.'), names())
                    : fmt(_('Hold {keys} until the phone shows something.'), names()),
            hold: keys,
            seconds: HOLD_SECONDS,
        },
    ];
    if (next === 'again') {
        made.push({
            text: () => _('Let go of Power for one second when you see the logo, then hold it again.'),
            hold: keys,
            seconds: HOLD_SECONDS,
        });
    }
    if (next === 'release') {
        made.push({
            text: () =>
                fmt(_('Let go of Power when the phone vibrates or shows its logo. Keep holding {keys}.'), {
                    keys: together(rest),
                }),
            hold: rest,
            seconds: HOLD_SECONDS,
        });
    }
    if (next === 'menu') {
        made.push({
            text: () =>
                recovery
                    ? _('Let go. Go to the recovery with the volume keys and confirm with Power.')
                    : _('Let go. Go to fastboot with the volume keys and confirm with Power.'),
            hold: [],
        });
    }
    if (download) {
        made.push({
            text: () => _('Press Volume up briefly to accept the warning and connect the cable.'),
            hold: ['volume-up'],
        });
    } else if (!recovery && !connect && cable !== true) made.push(connectCable);
    return made;
}

function combo(kind: 'fastboot' | 'download' | 'other' | 'recovery', text: string, usual: boolean): Combo[] {
    const word = parse(text);
    if (word === undefined) return [];
    const { cable, connect } = word;
    return [
        {
            id: kind === 'other' ? 'download' : kind,
            name: () =>
                kind === 'recovery'
                    ? _('Recovery')
                    : kind === 'fastboot'
                      ? _('Fastboot')
                      : _('Download mode'),
            ...((kind === 'fastboot' || kind === 'download') && { goal: kind }),
            notes: () => [
                ...(usual
                    ? [_('These keys are usual for this maker. Nobody has confirmed them for this phone.')]
                    : []),
                cable === true
                    ? _('Switch the phone off first and leave the USB cable connected.')
                    : cable === false || connect
                      ? _('Switch the phone off first and unplug the USB cable.')
                      : _('Switch the phone off first.'),
            ],
            steps: steps(word, kind === 'recovery', kind === 'download'),
            traps: [],
        },
    ];
}

/** The drawings with the measured places of the keys. One body each, so only that model gets it. */
const MEASURED: Readonly<Record<string, string>> = {
    fajita: 'oneplus6t',
    apollon: 'mi10tpro',
    m7: 'htc-m7',
    starlte: 'galaxy-s9',
};

/** Makers whose phones run no Android and have other keys. */
const OTHER_BOOTLOADERS: ReadonlySet<string> = new Set(['Microsoft', 'PINE64', 'Purism']);
const ANDROID: KeyRow = ['', 'fastboot', 'DP', 'UP'];

/** A phone nobody has measured, or a tablet nobody has: about the size of the phones of today. */
const COMMON_SIZE = [75, 160] as const;

function sizeOf(text: string): readonly [number, number] {
    const [width, height] = text.split('x').map(Number);
    return width !== undefined && height !== undefined && width > 0 && height > 0
        ? [width, height]
        : COMMON_SIZE;
}

/** The guide of a phone. Every phone has one; without known keys it has a drawing and no combinations. */
export function profileFor(model: PhoneModel): DeviceProfile {
    const { codename, vendor, name } = model;
    const own = PHONE_KEYS[codename.toLowerCase()];
    const usual = OTHER_BOOTLOADERS.has(vendor) ? undefined : (USUAL_KEYS[vendor] ?? ANDROID);
    // A phone of its own row keeps the gap: its keys are known to be special.
    const row = own ?? usual;
    const mode = row?.[1] === 'fastboot' || row?.[1] === 'download' ? row[1] : 'other';
    const combos =
        row === undefined
            ? []
            : [...combo(mode, row[2], own === undefined), ...combo('recovery', row[3], own === undefined)];
    const measured = findProfile(MEASURED[codename.toLowerCase()] ?? '');
    if (measured !== undefined) {
        const has = new Set(measured.combos.map(({ id }) => id));
        return { ...measured, combos: [...measured.combos, ...combos.filter(({ id }) => !has.has(id))] };
    }
    const [width, height] = sizeOf(own?.[0] ?? '');
    const used = new Set(combos.flatMap((one) => one.steps.flatMap(({ hold }) => hold)));
    const home = used.has('home');
    const edge = Math.min(width * 0.03, 4);
    const top = home ? 13 : edge + 1;
    const bottom = home ? 14 : edge + 1;
    return {
        id: codename,
        name: `${vendor} ${name}`,
        width,
        height,
        corner: 9,
        screen: { x: edge, y: top, width: width - 2 * edge, height: height - top - bottom },
        keys: typicalKeys(model, { width, height }, used),
        combos,
        typical: true,
    };
}
