// CalyxOS: Android with microG. Guided: its installer writes the firmware of the phone and locks the
// bootloader again, which docs/systems.md rules out.
//
// Phones: https://calyxos.org/install/ (2026-12-24).

import { _ } from '../../i18n.js';
import { guidedProvider, phoneRows } from './table.js';

export const calyxos = guidedProvider(
    {
        id: 'calyxos',
        name: 'CalyxOS',
        family: 'android',
        summary: () => _('Android for privacy, with a free replacement for the Google services.'),
        homepage: 'https://calyxos.org/',
        guide: 'https://calyxos.org/install/',
        installer: { name: 'CalyxOS Web Installer', url: 'https://calyxos.org/install/' },
    },
    phoneRows([
        ['FP6', 'Fairphone', '(Gen. 6 and Gen. 6+)'],
        ['FP5', 'Fairphone', '5'],
        ['FP4', 'Fairphone', '4'],
        ['fogo', 'Motorola', 'moto g 5G - 2024'],
        ['bangkk', 'Motorola', 'moto g84 5G'],
        ['fogos', 'Motorola', 'moto g34 5G and g45 5G'],
        ['rhode', 'Motorola', 'moto g52'],
        ['hawao', 'Motorola', 'moto g42'],
        ['devon', 'Motorola', 'moto g32'],
        ['stallion', 'Google', 'Pixel 10a'],
        ['tegu', 'Google', 'Pixel 9a'],
        ['comet', 'Google', 'Pixel 9 Pro Fold'],
        ['komodo', 'Google', 'Pixel 9 Pro XL'],
        ['caiman', 'Google', 'Pixel 9 Pro'],
        ['tokay', 'Google', 'Pixel 9'],
        ['akita', 'Google', 'Pixel 8a'],
        ['husky', 'Google', 'Pixel 8 Pro'],
        ['shiba', 'Google', 'Pixel 8'],
        ['felix', 'Google', 'Pixel Fold'],
        ['tangorpro', 'Google', 'Pixel Tablet'],
        ['lynx', 'Google', 'Pixel 7a'],
        ['cheetah', 'Google', 'Pixel 7 Pro'],
        ['panther', 'Google', 'Pixel 7'],
        ['bluejay', 'Google', 'Pixel 6a'],
        ['raven', 'Google', 'Pixel 6 Pro'],
        ['oriole', 'Google', 'Pixel 6'],
        ['otter', 'SHIFT', 'SHIFTphone 8'],
        ['barbet', 'Google', 'Pixel 5a (5G)'],
        ['bramble', 'Google', 'Pixel 4a (5G)'],
        ['redfin', 'Google', 'Pixel 5'],
    ]),
    () => [_('Its own installer does the work and locks the bootloader again at the end.')],
    ({ codename }) => `https://calyxos.org/install/devices/${codename}/`,
);
