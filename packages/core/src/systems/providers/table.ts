// What every provider needs: its phones by codename, and the shape of one that only leads to a guide.

import type { SystemProvider } from '../provider.js';
import type { PhoneModel, SystemInfo } from '../types.js';

/** A provider together with the phones it names; `index.ts` merges them. */
export interface PhoneProvider extends SystemProvider {
    readonly phones: readonly PhoneModel[];
}

/** Codenames differ only in case between projects: `FP4` and `fp4`. */
export const codenameKey = (codename: string): string => codename.toLowerCase();

export function byCodename<T extends PhoneModel>(phones: readonly T[]): (model: PhoneModel) => T | undefined {
    const table = new Map(phones.map((phone) => [codenameKey(phone.codename), phone]));
    return (model) => table.get(codenameKey(model.codename));
}

/** `[codename, vendor, name, ...aliases]`: short enough to read a table of them. */
export type PhoneRow = readonly [codename: string, vendor: string, name: string, ...aliases: string[]];

export const phoneRows = (rows: readonly PhoneRow[]): readonly PhoneModel[] =>
    rows.map(([codename, vendor, name, ...aliases]) => ({ codename, vendor, name, aliases }));

export function guidedProvider(
    info: SystemInfo,
    phones: readonly PhoneModel[],
    notes: (model: PhoneModel) => readonly string[],
    url: (model: PhoneModel) => string = () => info.guide,
): PhoneProvider {
    const find = byCodename(phones);
    return {
        info,
        phones,
        supports: (model) => find(model) !== undefined,
        support: () => 'guided',
        url,
        notes,
        sources: () => [],
        releases: () => [],
        steps: () => [],
    };
}
