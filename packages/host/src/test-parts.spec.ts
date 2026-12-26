// Which suites one process runs. A suite that no part names would be lost without a failure, so every
// part looks at the whole list before it starts.

import { describe, expect, it } from '@gjsify/unit';

type Suite = () => Promise<void>;

/** `wanted` is the part and the number of parts, as in `2/3`; undefined for all suites. */
export function suitesOfPart(
    suites: Readonly<Record<string, Suite>>,
    parts: readonly (readonly string[])[],
    wanted: string | null | undefined,
): Record<string, Suite> {
    const named = parts.flat();
    const faults = [
        ...Object.keys(suites)
            .filter((name) => !named.includes(name))
            .map((name) => `${name} is in no part`),
        ...named
            .filter((name, at) => named.indexOf(name) !== at)
            .map((name) => `${name} is in the parts twice`),
        ...named.filter((name) => !(name in suites)).map((name) => `there is no suite ${name}`),
    ];
    if (faults.length > 0) throw new Error(faults.join('\n'));
    if (wanted === null || wanted === undefined) return { ...suites };
    const part = parts.find((_part, at) => wanted === `${at + 1}/${parts.length}`);
    if (part === undefined) throw new Error(`there is no part ${wanted}, only ${parts.length} parts`);
    return Object.fromEntries(Object.entries(suites).filter(([name]) => part.includes(name)));
}

export default async () => {
    await describe('the parts of this suite', async () => {
        const none = async (): Promise<void> => undefined;
        const suites = { one: none, two: none, three: none };
        const split = (parts: readonly (readonly string[])[], wanted?: string) => (): string[] =>
            Object.keys(suitesOfPart(suites, parts, wanted));

        await it('run every suite once', async () => {
            const parts = [['one'], ['three', 'two']];
            expect(split(parts, '1/2')()).toStrictEqual(['one']);
            expect(split(parts, '2/2')()).toStrictEqual(['two', 'three']);
            expect(split(parts)()).toStrictEqual(['one', 'two', 'three']);
        });

        await it('are refused when a suite is missing, unknown or there twice', async () => {
            expect(split([['one'], ['two']], '1/2')).toThrow(/three is in no part/);
            expect(
                split(
                    [
                        ['one', 'two'],
                        ['two', 'three'],
                    ],
                    '1/2',
                ),
            ).toThrow(/two is in the parts twice/);
            expect(split([['one', 'two', 'three', 'four']], '1/1')).toThrow(/no suite four/);
            // The runner and the list have to agree on the number of parts.
            expect(split([['one'], ['two', 'three']], '1/3')).toThrow(/no part 1\/3/);
        });
    });
};
