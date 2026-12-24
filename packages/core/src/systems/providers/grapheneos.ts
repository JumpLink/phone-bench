// GrapheneOS: hardened Android for Pixel phones. Guided: the install writes the bootloader and the
// modem and locks the bootloader again, all of which docs/systems.md rules out.
//
// Phones: https://grapheneos.org/faq#supported-devices (2026-12-24).

import { _ } from '../../i18n.js';
import { guidedProvider, phoneRows } from './table.js';

const EXPERIMENTAL: ReadonlySet<string> = new Set(['yogi', 'kodiak', 'grizzly', 'cubs']);
const EXTENDED: ReadonlySet<string> = new Set(['raven', 'oriole']);

export const grapheneos = guidedProvider(
    {
        id: 'grapheneos',
        name: 'GrapheneOS',
        family: 'android',
        summary: () => _('Android made hard to break into, for Pixel phones.'),
        homepage: 'https://grapheneos.org/',
        guide: 'https://grapheneos.org/install/web',
        installer: { name: 'WebUSB installer', url: 'https://grapheneos.org/install/web' },
    },
    phoneRows([
        ['stallion', 'Google', 'Pixel 10a'],
        ['rango', 'Google', 'Pixel 10 Pro Fold'],
        ['mustang', 'Google', 'Pixel 10 Pro XL'],
        ['blazer', 'Google', 'Pixel 10 Pro'],
        ['frankel', 'Google', 'Pixel 10'],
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
        ['yogi', 'Google', 'Pixel 11 Pro Fold'],
        ['kodiak', 'Google', 'Pixel 11 Pro XL'],
        ['grizzly', 'Google', 'Pixel 11 Pro'],
        ['cubs', 'Google', 'Pixel 11'],
        ['raven', 'Google', 'Pixel 6 Pro'],
        ['oriole', 'Google', 'Pixel 6'],
    ]),
    ({ codename }) => [
        _('Its installer runs in the browser and locks the bootloader again at the end.'),
        ...(EXPERIMENTAL.has(codename)
            ? [_('The project calls its support for this phone experimental.')]
            : []),
        ...(EXTENDED.has(codename)
            ? [_('The maker no longer updates this phone. The project only bridges the time to a newer one.')]
            : []),
    ],
);
