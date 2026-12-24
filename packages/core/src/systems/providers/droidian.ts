// Droidian: Mobian on the Android kernel of the phone. Guided: each phone has its own page and package.
//
// Phones: the device images of release 101 (2026-10-23) at github.com/droidian-images/droidian. The
// codenames of the Volla phones are those of the UBports installer.

import { _ } from '../../i18n.js';
import { guidedProvider, phoneRows } from './table.js';

export const droidian = guidedProvider(
    {
        id: 'droidian',
        name: 'Droidian',
        family: 'linux',
        summary: () => _('Debian that keeps the Android drivers of the phone.'),
        homepage: 'https://droidian.org/',
        guide: 'https://github.com/droidian-images/droidian',
    },
    phoneRows([
        ['algiz', 'Volla', 'Phone Quintus'],
        ['bahamut', 'Sony', 'Xperia 5'],
        ['bronco', 'Motorola', 'ThinkPhone'],
        ['miatoll', 'Xiaomi', 'Redmi Note 9S / 9 Pro'],
        ['mimameid_h12', 'Volla', 'Phone 22'],
        ['mimir', 'Volla', 'Tablet'],
        ['pro1', 'F(x)tec', 'Pro¹'],
        ['pro1x', 'F(x)tec', 'Pro¹ X'],
        ['sargo', 'Google', 'Pixel 3a'],
        ['vidofnir_esim', 'Volla', 'Phone X23'],
        ['yggdrasil', 'Volla', 'Phone'],
        ['yggdrasilx', 'Volla', 'Phone X'],
    ]),
    () => [_('It needs a certain Android version on the phone first. The guide of the project says which.')],
);
