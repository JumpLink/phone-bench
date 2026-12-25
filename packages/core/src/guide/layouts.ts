// Where the keys of a phone sit. There is no public list of that, so this is
// what is usual for the maker and the time. The guide says so to the person.

import type { PhoneModel } from '../systems/types.js';
import type { Key, KeyId } from './profiles.js';

type Side = 'left' | 'right' | 'top' | 'back';

interface Layout {
    readonly volume: Side;
    readonly power: Side;
    /** On one side: Power sits above the volume keys. */
    readonly powerFirst?: true;
    readonly slider?: 'left' | 'right';
}

const RIGHT: Layout = { volume: 'right', power: 'right' };
const POWER_FIRST: Layout = { volume: 'right', power: 'right', powerFirst: true };
const SPLIT: Layout = { volume: 'left', power: 'right' };
const LEFT: Layout = { volume: 'left', power: 'left' };
const BACK: Layout = { volume: 'back', power: 'back' };

const words = (text: string): readonly string[] => text.split(' ');

/** Phones that differ from the others of their maker. */
const OWN: readonly (readonly [Layout, readonly string[]])[] = [
    [SPLIT, words('hammerhead mako maguro toro toroplus')],
    // Samsung: the keys moved to one side with the A series of 2019 and the S20.
    [
        SPLIT,
        words(
            'a3 a5 e7 a3xelte a5xelte a7xelte a5y17lte a7y17lte coreprimevelte j7elte crownlte starlte star2lte ' +
                'beyond0lte beyond1lte beyond2lte beyondx d2att d2spr d2tmo d2vzw ha3g hlte hltechn hltekor ' +
                'hltetmo herolte hero2lte i9100 i9300 i9305 jactivelte jflteatt jfltespr jfltevzw jfltexx jfvelte ' +
                'k3gxx kccat6 klte klteactivexx klteaio kltechn kltechnduo klteduos kltedv kltekdi kltekor ' +
                'kltesprsports ks01lte lentislte ms013g s3ve3gds s3ve3gjv s3ve3gxx s5neolte serrano3gxx ' +
                'serranodsdd serranoltexx t0lte zerofltexx zeroltexx',
        ),
    ],
    [LEFT, words('d1 d1x d2s d2x fp2 fp3')],
    [
        { ...SPLIT, slider: 'right' },
        words(
            'enchilada fajita guacamole guacamoleb hotdog hotdogb instantnoodle instantnoodlep kebab lemonade ' +
                'lemonadep lemonades martini avicii salami waffle aston dodge giulia',
        ),
    ],
    [{ ...SPLIT, slider: 'left' }, words('oneplus2 oneplus3 onyx cheeseburger dumpling')],
    [
        POWER_FIRST,
        words(
            'falcon peregrine titan thea condor otus surnia ghost victara clark lux osprey merlin harpia athene ' +
                'shamu yuga odin dogo sirius z3 z3c ivy sumire suzuran suzu kugo',
        ),
    ],
    [
        BACK,
        words('d800 d801 d802 d803 d850 d851 d852 d855 f400 g2m h811 h815 jag3gds jagnm ls990 vs985 m216'),
    ],
    [
        { volume: 'left', power: 'back' },
        words(
            'h830 h850 rs988 h870 h870d h872 h873 us997 h910 h918 h990 ls997 us996 us996d vs995 h932 joan l01k',
        ),
    ],
    [{ volume: 'right', power: 'top' }, words('m7 m7vzw m8 m8d t6 t6vzw')],
    [{ volume: 'back', power: 'top' }, words('z008 z00a z00d z00l z00t')],
    [SPLIT, words('fp6')],
];

const BY_MAKER: Readonly<Record<string, Layout>> = {
    Google: POWER_FIRST,
    LG: SPLIT,
    Meizu: SPLIT,
    Nothing: SPLIT,
    OPPO: SPLIT,
    OnePlus: SPLIT,
    Razer: SPLIT,
    Realme: SPLIT,
};

const layouts = new Map(
    OWN.flatMap(([layout, codenames]) => codenames.map((name) => [name, layout] as const)),
);

const layoutOf = ({ codename, vendor }: PhoneModel): Layout =>
    layouts.get(codename.toLowerCase()) ?? BY_MAKER[vendor] ?? RIGHT;

/** A key at the edge sticks out by this much, so a finger and an eye find it. */
const OUT = 1.4;
const DEPTH = 2;

/** The keys on a body of this size. `extra`: keys that some combination of the phone needs. */
export function typicalKeys(
    model: PhoneModel,
    { width, height }: { readonly width: number; readonly height: number },
    extra: ReadonlySet<KeyId>,
): readonly Key[] {
    const { volume, power, powerFirst, slider } = layoutOf(model);
    const together = volume === power;
    // A key is as long as a fingertip, on a tablet too.
    const long = Math.min(height * 0.07, 12);
    const from = height * (slider === undefined ? 0.24 : 0.28);
    const at = (id: KeyId, side: Side, along: number, length = long): Key => {
        switch (side) {
            case 'left':
                return { id, x: -OUT, y: along, width: DEPTH, height: length };
            case 'right':
                return { id, x: width - DEPTH + OUT, y: along, width: DEPTH, height: length };
            case 'top':
                return { id, x: width - 10 - length, y: -OUT, width: length, height: DEPTH };
            case 'back':
                return { id, x: width / 2 - 5, y: along, width: 10, height: length, back: true };
        }
    };
    const pair = (side: Side, y: number): readonly Key[] => [
        at('volume-up', side, y),
        at('volume-down', side, y + long + 0.5),
    ];
    const below = 2 * long + 5;
    // On the back Power sits between the volume keys.
    if (volume === 'back' && power === 'back') {
        return [
            at('volume-up', 'back', from - 8),
            at('power', 'back', from - 8 + long + 1),
            at('volume-down', 'back', from - 8 + 2 * (long + 1)),
        ];
    }
    const keys = [
        ...pair(volume, together && powerFirst === true ? from + long + 5 : from),
        at('power', power, together ? (powerFirst === true ? from : from + below) : from + long / 2),
    ];
    if (slider !== undefined) keys.push(at('alert', slider, from - 14, 7));
    if (extra.has('bixby')) keys.push(at('bixby', volume, from + below, 9));
    if (extra.has('home')) {
        keys.push({ id: 'home', x: width / 2 - 8, y: height - 11, width: 16, height: 6 });
    }
    return keys;
}
