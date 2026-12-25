// LineageOS: official nightly builds for each phone.
//
// Index: https://download.lineageos.org/api/v2/devices/<codename>/builds. Steps: see recovery.ts.

import { _ } from '../../i18n.js';
import type { IndexBodies } from '../provider.js';
import type { ImageFile, PhoneModel, Release } from '../types.js';
import { LINEAGEOS_PHONES } from './data/lineageos.js';
import { isSha256, isoDate, list, parseJson, size, str } from './json.js';
import { imageRoles, newestFirst, recoveryProvider } from './recovery.js';
import type { RecoveryRecipe } from './recovery.js';
import type { PhoneProvider } from './table.js';

const indexUrl = ({ codename }: PhoneModel): string =>
    `https://download.lineageos.org/api/v2/devices/${codename}/builds`;

function build(model: PhoneModel, recipe: RecoveryRecipe, entry: Readonly<Record<string, unknown>>) {
    const files = list(entry['files']);
    const file = (role: string, name: string): ImageFile | undefined => {
        const found = files.find(({ filename }) => filename === name);
        if (found === undefined || !isSha256(found['sha256'])) return undefined;
        const check = { kind: 'sha256', sha256: found['sha256'] } as const;
        return { role, name, url: str(found['url']), ...size(found['size']), check };
    };
    // `lineage-22.2-20261222-nightly-fajita-signed.zip`
    const pattern = /^lineage-(\d+(?:\.\d+)?)-(\d{8})-(\w+)-(.+)-signed\.zip$/;
    const zip = files.map(({ filename }) => pattern.exec(str(filename))).find((match) => match !== null);
    if (zip === undefined || zip === null || zip[4] !== model.codename) return undefined;
    const images = [
        ...imageRoles(recipe).map((partition) => file(partition, `${partition}.img`)),
        file('recovery-image', `${recipe.recovery}.img`),
        file('package', zip[0]),
    ];
    // One missing image would leave the phone half installed.
    if (!images.every((image) => image !== undefined)) return undefined;
    const release: Release = {
        system: 'lineageos',
        codename: model.codename,
        version: `${zip[1]}-${zip[2]}`,
        channel: zip[3] ?? '',
        date: isoDate(entry['date']),
        files: images,
    };
    return release;
}

// apollon: github.com/LineageOS/android_device_xiaomi_sm8250-common, rootdir/etc/fstab.qcom.
const HANDS_FREE = ['apollon'];

const { recipeOf, ...shared } = recoveryProvider(LINEAGEOS_PHONES, 'LineageOS', true, indexUrl, HANDS_FREE);

export const lineageos: PhoneProvider = {
    info: {
        id: 'lineageos',
        name: 'LineageOS',
        family: 'android',
        summary: () => _('Android without Google apps, updated for years after the maker stops.'),
        homepage: 'https://lineageos.org/',
        guide: 'https://wiki.lineageos.org/devices/',
    },
    ...shared,
    url: ({ codename }) => `https://wiki.lineageos.org/devices/${codename}/`,
    releases(model: PhoneModel, bodies: IndexBodies) {
        const recipe = recipeOf(model);
        if (recipe === undefined) return [];
        return list(parseJson(bodies.get(indexUrl(model))))
            .map((entry) => build(model, recipe, entry))
            .filter((release) => release !== undefined)
            .sort(newestFirst);
    },
};
