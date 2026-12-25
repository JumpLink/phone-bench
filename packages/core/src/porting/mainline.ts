// What the mainline Linux kernel knows of a phone: its processor, its boards, its chips.
//
// The kernel of a maker has other names for the same chip: `qcom,fsa4480-i2c` is `fcs,fsa4480` in
// mainline. So a chip counts as similar when the part number is the same. That is a hint where to
// look, no promise: a driver may lack what this phone needs.

import { MAINLINE_BOARDS, MAINLINE_DRIVERS } from './data/mainline.js';

export interface Mainline {
    /** `same`: the driver answers to this very name. `similar`: it knows the part number. */
    readonly match: 'same' | 'similar';
    readonly compatible: string;
    /** The driver in the source of Linux, without its ending. */
    readonly driver: string;
}

export interface MainlineProcessor {
    /** The name in mainline, such as `sm8250`. */
    readonly name: string;
    /** The boards with it, those of the same maker first. */
    readonly boards: readonly string[];
}

/** The names Qualcomm gives its processors inside the kernel, and the ones mainline uses. */
const PROCESSORS: Readonly<Record<string, string>> = {
    msmnile: 'sm8150',
    kona: 'sm8250',
    lahaina: 'sm8350',
    taro: 'sm8450',
    kalama: 'sm8550',
    pineapple: 'sm8650',
    sun: 'sm8750',
    lito: 'sm7250',
    lagoon: 'sm6350',
    yupik: 'sm7325',
    atoll: 'sm7125',
    trinket: 'sm6125',
    bengal: 'sm6115',
    holi: 'sm4350',
    blair: 'sm6375',
    zuma: 'zuma',
};

interface Known {
    readonly compatible: string;
    readonly driver: string;
    readonly parts: readonly string[];
}

/** The words of a name that can be part numbers: letters and digits, five at least. */
export const partsOf = (name: string): string[] =>
    name
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((word) => word.length >= 5 && /[a-z]/.test(word) && /\d/.test(word));

let known:
    | { readonly names: ReadonlyMap<string, Known>; readonly parts: ReadonlyMap<string, Known> }
    | undefined;

/** Read once, when somebody asks. */
function table(): NonNullable<typeof known> {
    if (known !== undefined) return known;
    const names = new Map<string, Known>();
    const parts = new Map<string, Known>();
    for (const line of MAINLINE_DRIVERS.trim().split('\n')) {
        const [driver = '', ...compatibles] = line.split(' ');
        for (const compatible of compatibles) {
            const one = { compatible, driver, parts: partsOf(compatible.slice(compatible.indexOf(',') + 1)) };
            // A chip on I2C and SPI has a driver for each; I2C comes first and is usual in a phone.
            if (!names.has(compatible)) names.set(compatible, one);
            for (const part of one.parts) if (!parts.has(part)) parts.set(part, one);
        }
    }
    known = { names, parts };
    return known;
}

/** `bq2597x` stands for `bq25970`, `bq25975` and more. */
export const sameFamily = (part: string, other: string): boolean =>
    part.length === other.length &&
    [...part].every((letter, at) => letter === other[at] || (letter === 'x' && /\d/.test(other[at] ?? '')));

/** The driver of mainline for one of these names of a chip, the best match first. */
export function findMainline(names: readonly string[]): Mainline | undefined {
    const { names: all, parts } = table();
    const answer = (match: Mainline['match'], { compatible, driver }: Known): Mainline => ({
        match,
        compatible,
        driver,
    });
    for (const name of names) {
        const one = all.get(name);
        if (one !== undefined) return answer('same', one);
    }
    const wanted = names.flatMap(partsOf);
    for (const part of wanted) {
        const one = parts.get(part);
        if (one !== undefined) return answer('similar', one);
    }
    for (const part of wanted.filter((word) => /\dx+$/.test(word))) {
        for (const [other, one] of parts) if (sameFamily(part, other)) return answer('similar', one);
    }
    return undefined;
}

/** What mainline has for this processor; `makers` are names of the maker of the phone. */
export function findProcessor(
    platform: string,
    makers: readonly string[] = [],
): MainlineProcessor | undefined {
    const name = PROCESSORS[platform.toLowerCase()] ?? platform.toLowerCase();
    if (name === '') return undefined;
    const boards = MAINLINE_BOARDS.trim()
        .split('\n')
        .flatMap((line) => line.split(' ').slice(1))
        .filter((board) => board.startsWith(`${name}-`));
    if (boards.length === 0) return undefined;
    const own = (board: string): boolean =>
        makers.some((maker) => maker !== '' && board.includes(`-${maker.toLowerCase()}-`));
    return { name, boards: [...boards.filter(own), ...boards.filter((board) => !own(board))] };
}
