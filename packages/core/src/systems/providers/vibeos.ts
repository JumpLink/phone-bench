// VibeOS: Debian with GNOME Shell on phones, installed from the recovery of LineageOS.
//
// Guided, after the INSTALL-*.txt beside the images (https://vibeos.top/images/0.2.5/):
// - s10-family, s20, poco and nabu rewrite the partition table, which docs/systems.md rules out;
// - s5e leaves the table alone, but its text says "not yet tried on a tablet".

import { _ } from '../../i18n.js';
import { guidedProvider, phoneRows } from './table.js';

// The text that comes with each image is the guide for it.
const TEXTS: Readonly<Record<string, string>> = {
    beyond0lte: 's10-family',
    beyond1lte: 's10-family',
    beyond2lte: 's10-family',
    gts4lvwifi: 's5e',
    nabu: 'nabu',
    r8s: 's20',
    surya: 'poco',
};

export const vibeos = guidedProvider(
    {
        id: 'vibeos',
        name: 'VibeOS',
        family: 'linux',
        summary: () => _('Debian with GNOME, made for a few phones and tablets.'),
        homepage: 'https://vibeos.top/',
        guide: 'https://vibeos.top/releases',
    },
    phoneRows([
        ['beyond0lte', 'Samsung', 'Galaxy S10e'],
        ['beyond1lte', 'Samsung', 'Galaxy S10'],
        ['beyond2lte', 'Samsung', 'Galaxy S10+'],
        ['gts4lvwifi', 'Samsung', 'Galaxy Tab S5e (Wi-Fi)'],
        ['nabu', 'Xiaomi', 'Pad 5'],
        ['r8s', 'Samsung', 'Galaxy S20 FE'],
        ['surya', 'Xiaomi', 'POCO X3 NFC'],
    ]),
    ({ codename }) => [
        codename === 'gts4lvwifi'
            ? _('The project says that nobody has tried this image on a tablet yet.')
            : _(
                  'The install changes the partition table of the phone. The way back to Android needs the table from before, so read the guide to the end first.',
              ),
    ],
    ({ codename }) => `https://vibeos.top/images/0.2.5/INSTALL-${TEXTS[codename]}.txt`,
);
