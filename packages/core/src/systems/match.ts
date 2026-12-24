// Which model a phone is, from the names it gives itself.

import type { Match, PhoneFacts, PhoneModel } from './types.js';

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
