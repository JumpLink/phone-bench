// Cheip OS: a web system for old phones. Guided: its browser installer writes to the card of the Lumias.
//
// Phones: site/devices.json of github.com/cheipstudio-cmyk/cheip-os, those with `install: lumia-sd`. They
// never ran Android, so the codename is the one of the project.

import { _ } from '../../i18n.js';
import { guidedProvider, phoneRows } from './table.js';

const TESTING: ReadonlySet<string> = new Set(['microsoft-tesla', 'microsoft-dempsey', 'microsoft-makepeace']);

export const cheipOs = guidedProvider(
    {
        id: 'cheip-os',
        name: 'Cheip OS',
        family: 'linux',
        summary: () => _('A small system that gives old Lumia phones a second life.'),
        homepage: 'https://cheipstudio-cmyk.github.io/cheip-os/',
        guide: 'https://cheipstudio-cmyk.github.io/cheip-os/',
        installer: { name: 'Cheip OS', url: 'https://cheipstudio-cmyk.github.io/cheip-os/' },
    },
    phoneRows([
        ['microsoft-superman-lte', 'Microsoft', 'Lumia 735', 'Lumia 735', 'RM-1038', 'RM-1039', 'superman'],
        ['microsoft-tesla', 'Microsoft', 'Lumia 830', 'Lumia 830', 'RM-983', 'RM-984', 'RM-985', 'tesla'],
        [
            'microsoft-dempsey',
            'Microsoft',
            'Lumia 640 LTE',
            'Lumia 640',
            'RM-1072',
            'RM-1073',
            'RM-1077',
            'dempsey',
        ],
        [
            'microsoft-makepeace',
            'Microsoft',
            'Lumia 640 XL',
            'Lumia 640 XL',
            'RM-1062',
            'RM-1063',
            'RM-1064',
            'RM-1065',
            'RM-1066',
            'makepeace',
        ],
    ]),
    ({ codename }) => [
        _('Its installer runs in the browser and leaves Windows on the phone.'),
        ...(TESTING.has(codename) ? [_('The project still tests this phone.')] : []),
    ],
);
