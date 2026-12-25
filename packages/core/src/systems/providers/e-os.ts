// /e/OS: LineageOS with the services of the e Foundation.
//
// Index: https://images.ecloud.global/api/v2/devices/<codename>/downloads. Steps: see recovery.ts; the
// generator takes a phone only when its page on doc.e.foundation flashes the same partitions.

import { _ } from '../../i18n.js';
import type { IndexBodies } from '../provider.js';
import type { ImageFile, PhoneModel, Release } from '../types.js';
import { E_OS_PHONES } from './data/e-os.js';
import { fields, isSha256, isoDate, list, parseJson, size, str } from './json.js';
import { imageRoles, newestFirst, recoveryProvider } from './recovery.js';
import type { RecoveryRecipe } from './recovery.js';
import type { PhoneProvider } from './table.js';

const indexUrl = ({ codename }: PhoneModel): string =>
    `https://images.ecloud.global/api/v2/devices/${codename}/downloads`;
const page = ({ codename }: PhoneModel): string => `https://doc.e.foundation/devices/${codename}/install`;

function build(
    model: PhoneModel,
    recipe: RecoveryRecipe,
    entry: Readonly<Record<string, unknown>>,
): Release | undefined {
    const version = str(entry['display_version']);
    const channel = str(entry['type']);
    if (version === '' || !version.endsWith(`-${channel}-${model.codename}`)) return undefined;
    const file = (role: string, name: string, unpack?: ImageFile['unpack']): ImageFile | undefined => {
        const found = list(entry['files']).find(({ filename }) => filename === name);
        if (found === undefined || !isSha256(found['sha256'])) return undefined;
        const check = { kind: 'sha256', sha256: found['sha256'] } as const;
        return {
            role,
            name,
            url: str(found['url']),
            ...size(found['size']),
            check,
            ...(unpack && { unpack }),
        };
    };
    // A phone with more images gets them in one zip, the others get the bare recovery.
    const archived = (role: string, image: string): ImageFile | undefined =>
        file(role, `recovery-IMG-e-${version}.zip`, { kind: 'zip', member: `${image}-e-${version}.img` });
    const files = [
        ...imageRoles(recipe).map((partition) => archived(partition, partition)),
        file('recovery-image', `recovery-e-${version}.img`) ?? archived('recovery-image', 'recovery'),
        file('package', `e-${version}.zip`),
    ];
    if (!files.every((one) => one !== undefined)) return undefined;
    const android = entry['android_version'];
    return {
        system: 'e-os',
        codename: model.codename,
        version: str(entry['version']),
        channel,
        ...(typeof android === 'number' && { variant: `Android ${android}` }),
        date: isoDate(entry['date']),
        files,
    };
}

/**
 * The builds of the newest Android. The index goes on with older ones, but the install page links only
 * the newest (all 101 phones with a recipe, 2026-12-25): the firmware in an older package can be older
 * than what is on the phone, and a bootloader that forbids the way back then never starts again.
 */
function newestAndroid(entries: ReturnType<typeof list>): ReturnType<typeof list> {
    const android = (entry: (typeof entries)[number]): number => Number(entry['android_version'] ?? 0);
    const newest = Math.max(...entries.map(android));
    return entries.filter((entry) => android(entry) === newest);
}

const officialFirst = (a: Release, b: Release): number =>
    Number(b.channel === 'official') - Number(a.channel === 'official') || newestFirst(a, b);

const { recipeOf, ...shared } = recoveryProvider(E_OS_PHONES, '/e/OS', false, indexUrl);

export const eOs: PhoneProvider = {
    info: {
        id: 'e-os',
        name: '/e/OS',
        family: 'android',
        summary: () => _('Android without Google, with its own app store and cloud.'),
        homepage: 'https://e.foundation/e-os/',
        guide: 'https://doc.e.foundation/devices',
        installer: { name: '/e/OS Installer', url: 'https://e.foundation/installer/' },
    },
    ...shared,
    url: page,
    releases(model: PhoneModel, bodies: IndexBodies) {
        const recipe = recipeOf(model);
        if (recipe === undefined) return [];
        return newestAndroid(list(fields(parseJson(bodies.get(indexUrl(model))))['builds']))
            .map((entry) => build(model, recipe, entry))
            .filter((release) => release !== undefined)
            .sort(officialFirst);
    },
    warnings: (model, release, facts) => [
        // Every install page of doc.e.foundation starts with this.
        _('Going back to an older Android than the one on the phone can damage some phones for good.'),
        ...shared.warnings(model, release, facts),
    ],
};
