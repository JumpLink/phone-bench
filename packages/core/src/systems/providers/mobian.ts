// Mobian: Debian for phones.
//
// Guided. The images are at https://images.mobian.org/qcom/: one tar.xz for each chip, with a boot image
// for every phone (`mobian-sdm845-phosh-<date>.boot-axolotl.img`) and one sparse root image; see
// salsa.debian.org/Mobian-team/mobian-recipes, devices/qcom/extract-{bootimg,parts}.sh. The names in the
// archive carry a build date the index does not give, and the wiki with the flash commands could not be
// read, so no step can be cited.
//
// Phones: devices/qcom/configs/*.toml of the same repository, for the chips with published images.

import { _ } from '../../i18n.js';
import { guidedProvider, phoneRows } from './table.js';

export const mobian = guidedProvider(
    {
        id: 'mobian',
        name: 'Mobian',
        family: 'linux',
        summary: () => _('Debian for phones, with Phosh or Plasma Mobile.'),
        homepage: 'https://mobian.org/',
        guide: 'https://wiki.debian.org/Mobian/Devices',
    },
    phoneRows([
        ['akari', 'Sony', 'Xperia XZ2'],
        ['akatsuki', 'Sony', 'Xperia XZ3'],
        ['apollo', 'Sony', 'Xperia XZ2 Compact'],
        ['axolotl', 'SHIFT', 'SHIFT6mq'],
        ['beryllium', 'Xiaomi', 'POCO F1'],
        ['blueline', 'Google', 'Pixel 3'],
        ['bonito', 'Google', 'Pixel 3a XL'],
        ['enchilada', 'OnePlus', '6'],
        ['fajita', 'OnePlus', '6T'],
        ['FP4', 'Fairphone', '4'],
        ['FP5', 'Fairphone', '5'],
        ['judyln', 'LG', 'G7 ThinQ'],
        ['judyp', 'LG', 'V35 ThinQ'],
        ['otter', 'SHIFT', 'SHIFTphone 8'],
        ['pdx213', 'Sony', 'Xperia 10 III'],
        ['polaris', 'Xiaomi', 'Mi MIX 2S'],
        ['sargo', 'Google', 'Pixel 3a'],
        ['starqltechn', 'Samsung', 'Galaxy S9 (China/Latam)'],
    ]),
    () => [_('The images are test builds. The Debian wiki has the steps for each phone.')],
);
