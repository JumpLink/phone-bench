// Denial Mobile: Arch Linux ARM with the Denial desktop.
//
// Steps: https://manual.denialwm.org/docs/install-on-a-phone/. The bootloader writes `boot` and
// `init_boot` on the active slot. The phone then starts into Denial's own fastboot, the install screen,
// and that one writes `userdata`; github.com/denialwm/phonewave, image/README.md.
//
// Kernel index: clear-signed with the key in keys.ts. System: a zip with a checksum file beside it and
// no signature (2026-12-24), so only https vouches for it; `warnings` says so. The index has no end
// date: an old copy of it would still verify, so the release shows the day of its kernel.

import { _, fmt } from '../../i18n.js';
import type { IndexBodies } from '../provider.js';
import type { ImageFile, InstallStep, Partition, PhoneModel, Release } from '../types.js';
import { fields, isSha256, isoDate, list, parseJson, size, str } from './json.js';
import { byCodename, phoneRows } from './table.js';
import type { PhoneProvider } from './table.js';

const IMAGES = 'https://packages.denialwm.org/images/';
const BOOT = `${IMAGES}boot/`;
const BOOT_INDEX = `${BOOT}index.json.asc`;
const GUIDE = 'https://manual.denialwm.org/docs/install-on-a-phone/';

const PHONES = phoneRows([
    ['aston', 'OnePlus', '12R'],
    ['erhai', 'OnePlus', 'Pad 3'],
    ['iceland', 'OnePlus', 'Pad 4'],
    ['ivan', 'OnePlus', 'Nord CE 2 5G'],
    ['nx809j', 'Nubia', 'RedMagic 11 Pro'],
    ['oriole', 'Google', 'Pixel 6'],
    ['pissarro', 'Xiaomi', 'Redmi Note 11 Pro+ 5G'],
    ['roadstr', 'Motorola', 'Edge 70'],
    ['rtwo', 'Motorola', 'Edge 40 Pro'],
    ['tb373fu', 'Lenovo', 'Idea Tab Pro'],
    ['vili', 'Xiaomi', '11T Pro'],
]);
const find = byCodename(PHONES);

interface Recipe {
    readonly partitions: readonly ('boot' | 'init_boot')[];
    /** The stock release the guide names as tested. */
    readonly firmware: string;
}
// The table of the guide, for the phones that are also in the signed index. nx809j: its bootloader
// writes no boot images. oriole and rtwo: only in the guide, without a signed entry.
const BOTH = ['boot', 'init_boot'] as const;
const RECIPES: ReadonlyMap<string, Recipe> = new Map<string, Recipe>([
    ['aston', { partitions: BOTH, firmware: 'Kailua.LA.1.0.r1-02022-STD.PROD-1' }],
    ['erhai', { partitions: BOTH, firmware: 'Pakala.LA.1.0.r1-01218-STD.PROD-1' }],
    ['iceland', { partitions: BOTH, firmware: 'Kaanapali.LA.1.0.r1-00975-STD.PROD-1' }],
    ['ivan', { partitions: ['boot'], firmware: 'IV2201_11_A.13' }],
    ['pissarro', { partitions: ['boot'], firmware: 'V816.0.15.0.TKTEUXM' }],
    ['roadstr', { partitions: BOTH, firmware: 'W1WR36.39-115' }],
    [
        'tb373fu',
        { partitions: BOTH, firmware: 'TB373FU_ROW_OPEN_USER_M21.814_A16_ZUI_17.5.10.057_ST_260311' },
    ],
    ['vili', { partitions: ['boot'], firmware: 'V14.0.18.0.TKDEUXM' }],
]);

function kernel(
    role: Partition,
    entries: unknown,
): { file: ImageFile; date: string; id: string } | undefined {
    const [newest] = [...list(entries)].sort((a, b) => isoDate(b['date']).localeCompare(isoDate(a['date'])));
    const path = str(newest?.['file']);
    // One folder and a file name, nothing that could lead out of it.
    if (newest === undefined || !/^[\w-]+\/[\w.-]+\.img\.zst$/.test(path)) return undefined;
    if (!isSha256(newest['packed_sha256'])) return undefined;
    return {
        id: str(newest['id']),
        date: isoDate(newest['date']),
        file: {
            role,
            name: path.slice(path.indexOf('/') + 1),
            url: `${BOOT}${path}`,
            ...size(newest['packed_size']),
            check: { kind: 'sha256', sha256: newest['packed_sha256'] },
            unpack: { kind: 'zstd' },
        },
    };
}

/** The newest system zip of the folder that has a checksum beside it. */
function system(listing: string): { file: ImageFile; version: string } | undefined {
    const names = new Set([...listing.matchAll(/href="([^"/]+)"/g)].map((match) => match[1]));
    const versions = [...names]
        .map((name) => /^denial-mobile-(\d{4}\.\d{2}\.\d{2})\.zip$/.exec(name ?? '')?.[1])
        .filter((version) => version !== undefined && names.has(`denial-mobile-${version}.zip.sha256`))
        .sort();
    const version = versions.at(-1);
    if (version === undefined) return undefined;
    const folder = `denial-mobile-${version}`;
    return {
        version,
        file: {
            role: 'userdata',
            name: `${folder}.zip`,
            url: `${IMAGES}${folder}.zip`,
            check: { kind: 'sha256-file', url: `${IMAGES}${folder}.zip.sha256` },
            unpack: { kind: 'zip', member: `${folder}/userdata.img` },
        },
    };
}

export const denial: PhoneProvider = {
    info: {
        id: 'denial',
        name: 'Denial Mobile',
        family: 'linux',
        summary: () => _('Arch Linux with the Denial desktop, which also runs Android apps.'),
        homepage: 'https://denialwm.org/',
        guide: GUIDE,
    },
    phones: PHONES,
    supports: (model) => find(model) !== undefined,
    support: (model) => (RECIPES.has(model.codename) ? 'automatic' : 'guided'),
    url: () => GUIDE,
    notes: (model) =>
        RECIPES.has(model.codename)
            ? []
            : [
                  model.codename === 'nx809j'
                      ? _(
                            'The bootloader of this phone does not write these images. The guide of the project shows the way.',
                        )
                      : _('The signed list of the project does not have this phone yet. Follow its guide.'),
              ],
    sources: (model) =>
        RECIPES.has(model.codename) ? [{ url: BOOT_INDEX, clearsigned: 'denial' }, { url: IMAGES }] : [],
    releases(model: PhoneModel, bodies: IndexBodies): readonly Release[] {
        const recipe = RECIPES.get(model.codename);
        const index = fields(parseJson(bodies.get(BOOT_INDEX)));
        const device = fields(fields(index['devices'])[model.codename]);
        const root = system(bodies.get(IMAGES) ?? '');
        const partitions = device['partitions'];
        if (isoDate(index['signed']) === '') return [];
        if (recipe === undefined || root === undefined || device['bootloader'] !== true) return [];
        // The list has moved on from the table above: do not guess what changed.
        if (!Array.isArray(partitions) || partitions.join() !== recipe.partitions.join()) return [];
        const boot = kernel('boot', device['boot']);
        const init = recipe.partitions.length > 1 ? kernel('init_boot', index['init_boot']) : undefined;
        if (boot === undefined || (recipe.partitions.length > 1 && init === undefined)) return [];
        return [
            {
                system: 'denial',
                codename: model.codename,
                version: `${root.version}+${boot.id}`,
                channel: 'stable',
                variant: `kernel ${boot.date}`,
                date: root.version.replaceAll('.', '-'),
                files: [boot.file, ...(init === undefined ? [] : [init.file]), root.file],
            },
        ];
    },
    steps(model: PhoneModel): readonly InstallStep[] {
        const recipe = RECIPES.get(model.codename);
        if (recipe === undefined) return [];
        return [
            {
                kind: 'person',
                text: () =>
                    fmt(
                        _(
                            "Denial uses files of the maker's own system, which has to be on the phone. It was tested with the release {firmware}. Stop here if another system is on the phone.",
                        ),
                        { firmware: recipe.firmware },
                    ),
            },
            ...recipe.partitions.map((partition): InstallStep => ({
                kind: 'flash',
                partition,
                file: partition,
            })),
            { kind: 'reboot', to: 'system' },
            {
                kind: 'person',
                text: () =>
                    _(
                        'Wait until the install screen of Denial appears. If another system starts instead, restart the phone and hold a volume key from the logo on.',
                    ),
                until: 'installScreen',
            },
            { kind: 'flash', partition: 'userdata', file: 'userdata' },
            { kind: 'reboot', to: 'system' },
        ];
    },
    warnings: (_model, _release, { currentSlot }) => [
        // The guide says the active slot; the project's own phones all run from b (phonewave, devices/).
        ...(currentSlot === 'a'
            ? [
                  _(
                      'The phone runs from slot a, and the install goes there. The project itself uses slot b, so slot a is less proven.',
                  ),
              ]
            : []),
        _(
            'The project signs its kernels, but not the system image: only the connection to its server vouches for that one.',
        ),
        _('An Android on the other slot can lose its encrypted data too.'),
        _('On a phone with a partition named "denial", follow the guide of the project instead.'),
    ],
};
