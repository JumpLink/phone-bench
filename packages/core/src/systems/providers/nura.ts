// Nura, until 2026-09 postmarketOS: a Linux of its own with GNOME, Phosh, Plasma or Sxmo.
//
// Index: https://images.nura.eco/bpo/index.json. Steps: the Nura entries of the UBports installer,
// github.com/ubports/installer-configs, v2/devices/{enchilada,axolotl,FP4}.yml. A phone without one
// is guided, although its package names fastboot: whether `dtbo` or `vbmeta` are in the way is not in it.

import { _ } from '../../i18n.js';
import { InstallError } from '../errors.js';
import type { IndexBodies } from '../provider.js';
import type { ImageFile, InstallStep, PhoneFacts, PhoneModel, Release } from '../types.js';
import { fields, isSha256, isoDate, list, parseJson, size, str } from './json.js';
import { newestFirst } from './recovery.js';
import { byCodename, phoneRows } from './table.js';
import type { PhoneProvider } from './table.js';

const INDEX = 'https://images.nura.eco/bpo/index.json';

// The phones and tablets of the index. The last alias is the name Nura uses.
const PHONES = phoneRows([
    ['a3', 'Samsung', 'Galaxy A3 (2015)', 'samsung-a3'],
    ['a5', 'Samsung', 'Galaxy A5 (2015)', 'samsung-a5'],
    ['axolotl', 'SHIFT', 'SHIFT6mq', 'shift-axolotl'],
    ['beryllium', 'Xiaomi', 'POCO F1', 'xiaomi-beryllium'],
    ['bonito', 'Google', 'Pixel 3a XL', 'google-bonito'],
    ['coreprimevelte', 'Samsung', 'Galaxy Core Prime VE LTE', 'samsung-coreprimevelte'],
    ['crackling', 'Wileyfox', 'Swift', 'wileyfox-crackling'],
    ['e7', 'Samsung', 'Galaxy E7', 'samsung-e7'],
    ['elish', 'Xiaomi', 'Mi Pad 5 Pro', 'xiaomi-elish'],
    ['enchilada', 'OnePlus', '6', 'oneplus-enchilada'],
    ['espresso10', 'Samsung', 'Galaxy Tab 2 10.1', 'samsung-espresso10'],
    ['espresso7', 'Samsung', 'Galaxy Tab 2 7.0', 'samsung-espresso7'],
    ['fajita', 'OnePlus', '6T', 'oneplus-fajita'],
    ['FP4', 'Fairphone', '4', 'fairphone-fp4'],
    ['FP5', 'Fairphone', '5', 'fairphone-fp5'],
    ['FP6', 'Fairphone', '(Gen. 6)', 'fairphone-fp6'],
    ['grandmax', 'Samsung', 'Galaxy Grand Max', 'samsung-grandmax'],
    ['gt510', 'Samsung', 'Galaxy Tab A 9.7 (2015)', 'samsung-gt510'],
    ['gt58', 'Samsung', 'Galaxy Tab A 8.0 (2015)', 'samsung-gt58'],
    ['librem5', 'Purism', 'Librem 5', 'purism-librem5'],
    ['m0', 'Samsung', 'Galaxy S III', 'samsung-m0'],
    ['manta', 'Google', 'Nexus 10', 'google-manta'],
    ['n900', 'Nokia', 'N900', 'nokia-n900'],
    ['nabu', 'Xiaomi', 'Pad 5', 'xiaomi-nabu'],
    ['pinephone', 'PINE64', 'PinePhone', 'pine64-pinephone'],
    ['pinephonepro', 'PINE64', 'PinePhone Pro', 'pine64-pinephonepro'],
    ['sargo', 'Google', 'Pixel 3a', 'google-sargo'],
    ['scorpio', 'Xiaomi', 'Mi Note 2', 'xiaomi-scorpio'],
    ['starqltechn', 'Samsung', 'Galaxy S9 (China/Latam)', 'samsung-starqltechn'],
]);
const find = byCodename(PHONES);

interface Recipe {
    /** The config sets slot a first. The bench has no such step, so the phone has to be on it. */
    readonly slotA?: boolean;
    /** The config asks for the maker's own system of this Android version. */
    readonly android?: string;
}
const RECIPES: ReadonlyMap<string, Recipe> = new Map<string, Recipe>([
    ['enchilada', {}],
    ['fajita', {}],
    ['axolotl', { slotA: true }],
    ['FP4', { slotA: true, android: '11' }],
]);
// FP5 and FP6 also erase `vendor_boot`, which no step of the bench does.

/** The panel names its image carries: two builds of one phone, and only the person can tell which. */
const PANELS: ReadonlySet<string> = new Set(['beryllium', 'bonito', 'elish']);

function image(role: string, entry: Readonly<Record<string, unknown>> | undefined): ImageFile | undefined {
    if (entry === undefined || !isSha256(entry['sha256'])) return undefined;
    return {
        role,
        name: str(entry['name']),
        url: str(entry['url']),
        ...size(entry['size']),
        check: { kind: 'sha256', sha256: entry['sha256'] },
        unpack: { kind: 'xz' },
    };
}

/** The newest complete pair of one interface. */
function newestPair(
    model: PhoneModel,
    device: string,
    channel: string,
    ui: Readonly<Record<string, unknown>>,
): Release[] {
    const images = list(ui['images']);
    const variant = str(ui['name']);
    const tail = `-nura-${channel}-${variant}-${device}`;
    return images
        .filter(({ name }) => str(name).endsWith(`${tail}.img.xz`))
        .map((root): Release | undefined => {
            const bootName = str(root['name']).replace(/\.img\.xz$/, '-boot.img.xz');
            const boot = image(
                'boot',
                images.find(({ name }) => name === bootName),
            );
            const userdata = image('userdata', root);
            if (boot === undefined || userdata === undefined) return undefined;
            return {
                system: 'nura',
                codename: model.codename,
                version: channel,
                channel: channel === 'edge' ? 'edge' : 'stable',
                variant,
                date: isoDate(root['timestamp']),
                files: [boot, userdata],
            };
        })
        .filter((release) => release !== undefined)
        .sort(newestFirst)
        .slice(0, 1);
}

const byVersion = (a: Release, b: Release): number =>
    Number(a.channel === 'edge') - Number(b.channel === 'edge') ||
    b.version.localeCompare(a.version) ||
    (a.variant ?? '').localeCompare(b.variant ?? '');

export const nura: PhoneProvider = {
    info: {
        id: 'nura',
        name: 'Nura',
        family: 'linux',
        summary: () => _('Linux made for a ten-year life of a phone. It was called postmarketOS.'),
        homepage: 'https://nura.eco/',
        guide: 'https://nura.eco/install/',
    },
    phones: PHONES,
    supports: (model) => find(model) !== undefined,
    support: (model) => (RECIPES.has(model.codename) ? 'automatic' : 'guided'),
    url: () => 'https://nura.eco/install/',
    notes: (model) => [
        ...(RECIPES.has(model.codename)
            ? []
            : [_('The bench knows no confirmed steps for this phone. Follow the guide of the project.')]),
        ...(PANELS.has(model.codename)
            ? [
                  _(
                      'This phone was built with different screens, and each needs its own image. Find out which one yours has first.',
                  ),
              ]
            : []),
    ],
    sources: (model) => (RECIPES.has(model.codename) ? [{ url: INDEX }] : []),
    releases(model: PhoneModel, bodies: IndexBodies) {
        const device = find(model)?.aliases.at(-1);
        if (device === undefined || !RECIPES.has(model.codename)) return [];
        return list(fields(parseJson(bodies.get(INDEX)))['releases'])
            .flatMap((release) =>
                list(release['devices'])
                    .filter(({ name }) => name === device)
                    .flatMap((entry) => list(entry['interfaces']))
                    .flatMap((ui) => newestPair(model, device, str(release['name']), ui)),
            )
            .sort(byVersion);
    },
    steps(model: PhoneModel, _release: Release, facts: PhoneFacts): readonly InstallStep[] {
        const recipe = RECIPES.get(model.codename);
        if (recipe === undefined) return [];
        if (recipe.slotA === true && facts.currentSlot !== 'a') {
            throw new InstallError(
                _(
                    'the steps for this phone are written for slot a, and the phone does not say that it runs from there. Follow the guide of the project.',
                ),
            );
        }
        return [
            ...(recipe.android === undefined
                ? []
                : [
                      {
                          kind: 'person' as const,
                          text: () =>
                              _(
                                  "The phone has to run the maker's own Android 11. With another system on it this install does not work. Stop here if it is another one.",
                              ),
                      },
                  ]),
            { kind: 'erase', partition: 'dtbo' },
            { kind: 'flash', partition: 'userdata', file: 'userdata' },
            { kind: 'flash', partition: 'boot', file: 'boot' },
            { kind: 'reboot', to: 'system' },
        ];
    },
};
