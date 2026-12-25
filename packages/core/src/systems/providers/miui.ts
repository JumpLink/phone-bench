// MIUI: the maker's own Android for a Xiaomi phone, as the way back from another system.
//
// Images: the "Fastboot" archives Xiaomi serves itself. It publishes no checksum for them, so the bench
// pins the SHA-256 of each archive somebody looked into; the MD5 Xiaomi puts into the file name fits it too.
//
// Steps: `flash_all.sh` in the archive, without the firmware. That script also writes the bootloader, the
// modem and the other chips. The systems the bench installs on these phones leave those alone, so the
// phone still has them, and a write that breaks off there could not be repaired over fastboot. The script
// erases `boot` first and writes it last: a run that breaks off ends in the bootloader, where it can go on.
// LineageOS on apollon replaces boot, dtbo, recovery, vbmeta, vbmeta_system and super (its updater-script).

import { _, fmt } from '../../i18n.js';
import type { ImageFile, InstallStep, Partition, PhoneModel } from '../types.js';
import { MIUI_ARCHIVES } from './data/miui.js';
import type { MiuiArchive } from './data/miui.js';
import { byCodename, phoneRows } from './table.js';
import type { PhoneProvider } from './table.js';

const PHONES = phoneRows([['apollon', 'Xiaomi', 'Mi 10T / Mi 10T Pro']]);
const find = byCodename(PHONES);

/** In the order they are written; `boot` makes the phone start and comes last. */
const ORDER = [
    'vbmeta',
    'vbmeta_system',
    'dtbo',
    'recovery',
    'super',
    'cust',
    'userdata',
    'boot',
] as const satisfies readonly Partition[];

const archivesOf = ({ codename }: PhoneModel): readonly MiuiArchive[] =>
    MIUI_ARCHIVES.filter((archive) => archive.codename === codename);

const files = ({ url, size, sha256, folder, images }: MiuiArchive): readonly ImageFile[] =>
    ORDER.map((partition) => ({
        role: partition,
        name: url.slice(url.lastIndexOf('/') + 1),
        url,
        size,
        check: { kind: 'sha256', sha256 },
        unpack: { kind: 'tar.gz', member: `${folder}/images/${partition}.img`, bytes: images[partition] },
    }));

export const miui: PhoneProvider = {
    info: {
        id: 'miui',
        name: 'MIUI',
        family: 'android',
        summary: () => _('The Android of Xiaomi that came with the phone: the way back from another system.'),
        homepage: 'https://www.mi.com/',
        guide: 'https://new.c.mi.com/global/miuidownload/index',
    },
    phones: PHONES,
    supports: (model) => find(model) !== undefined,
    support: (model) => (archivesOf(model).length > 0 ? 'automatic' : 'guided'),
    url: () => 'https://new.c.mi.com/global/miuidownload/index',
    notes: () => [_('Xiaomi no longer updates it. It is good for a sale, a repair or a comparison.')],
    sources: () => [],
    releases: (model) =>
        archivesOf(model).map((archive) => ({
            system: 'miui',
            codename: model.codename,
            version: archive.version,
            channel: 'stable',
            variant: archive.region,
            date: archive.date,
            files: files(archive),
        })),
    steps: (): readonly InstallStep[] => [
        { kind: 'erase', partition: 'boot' },
        { kind: 'erase', partition: 'metadata' },
        ...ORDER.map((partition): InstallStep => ({ kind: 'flash', partition, file: partition })),
        { kind: 'reboot', to: 'system' },
    ],
    warnings: (_model, { version }) => [
        fmt(
            _(
                'The bench writes MIUI, but not the firmware of the modem and the bootloader. That is still on the phone and has to be the one of {version}, as after a LineageOS from the bench.',
            ),
            { version },
        ),
        _(
            'Leave the bootloader unlocked afterwards. A phone that is locked with a system for another region does not start any more.',
        ),
    ],
};
