// Omamobile: Omarchy (Arch Linux ARM with Hyprland) on phones, on a mainline kernel.
//
// Guided. Only the Pixel 7 Pro has releases, and its install (docs/INSTALL.md of
// github.com/omamobile/omamobile) needs the project's own script: it takes Google's factory image, sets up
// the person's account and ends with steps on the running phone.
//
// Phones: the matrix in docs/DEVICES.md of the same repository, 2026-12-25. The Mi 10T Pro is a project of
// its own, github.com/Imdabossou/OmamobileApollo.

import { _ } from '../../i18n.js';
import { guidedProvider, phoneRows } from './table.js';

const PROJECT = 'https://github.com/omamobile/omamobile';
const APOLLON = 'https://github.com/Imdabossou/OmamobileApollo';

export const omamobile = guidedProvider(
    {
        id: 'omamobile',
        name: 'Omamobile',
        family: 'linux',
        summary: () => _('Arch Linux with Omarchy and Hyprland, made for the touch screen.'),
        homepage: 'https://omamobile.org/',
        guide: `${PROJECT}/blob/main/docs/INSTALL.md`,
    },
    phoneRows([
        ['achilles6', 'Lenovo', 'Tab M10 FHD Plus'],
        ['akita', 'Google', 'Pixel 8a'],
        ['apollon', 'Xiaomi', 'Mi 10T Pro'],
        ['cheetah', 'Google', 'Pixel 7 Pro'],
        ['coral', 'Google', 'Pixel 4 XL'],
        ['dodge', 'OnePlus', '13'],
        ['enchilada', 'OnePlus', '6'],
        ['felix', 'Google', 'Pixel Fold'],
        ['flame', 'Google', 'Pixel 4'],
        ['gta7litewifi', 'Samsung', 'Galaxy Tab A7 Lite (Wi-Fi)'],
        ['husky', 'Google', 'Pixel 8 Pro'],
        ['lynx', 'Google', 'Pixel 7a'],
        ['oriole', 'Google', 'Pixel 6'],
        ['panther', 'Google', 'Pixel 7'],
        ['r8q', 'Samsung', 'Galaxy S20 FE 5G'],
        ['raven', 'Google', 'Pixel 6 Pro'],
        ['spes', 'Xiaomi', 'Redmi Note 11'],
        ['tegu', 'Google', 'Pixel 9a'],
    ]),
    ({ codename }) => {
        if (codename === 'cheetah') {
            return [_('A preview for developers. Emergency calls do not work on it yet.')];
        }
        if (codename === 'apollon') {
            return [
                _(
                    'Do not use version 0.7.0 or older: it charges the battery beyond its limit, which can damage it and is dangerous. Read the page of the project first.',
                ),
                _('Made by somebody else than the project itself. It replaces Android on this phone.'),
            ];
        }
        return [_('Still being worked on: the project has no download for this phone yet.')];
    },
    ({ codename }) => {
        if (codename === 'cheetah') return `${PROJECT}/blob/main/docs/INSTALL.md`;
        return codename === 'apollon' ? APOLLON : `${PROJECT}/blob/main/docs/DEVICES.md`;
    },
);
