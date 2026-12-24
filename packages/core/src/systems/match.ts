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
 */
export function matchPhone(facts: Pick<PhoneFacts, 'names'>, models: readonly PhoneModel[]): Match {
    const found = new Map<string, PhoneModel>();
    for (const name of facts.names.map(plain)) {
        if (name === '' || SAYS_NOTHING.test(name)) continue;
        for (const model of models) {
            if ([model.codename, ...model.aliases].some((known) => plain(known) === name)) {
                found.set(model.codename, model);
            }
        }
    }
    const [first, ...rest] = found.values();
    if (first === undefined) return { kind: 'unknown', names: facts.names };
    if (rest.length > 0) return { kind: 'ambiguous', models: [first, ...rest] };
    return { kind: 'exact', model: first };
}
