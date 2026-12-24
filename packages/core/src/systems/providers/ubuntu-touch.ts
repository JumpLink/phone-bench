// Ubuntu Touch, by the UBports community. Guided: their installer has the steps of every phone.

import { _ } from '../../i18n.js';
import { UBUNTU_TOUCH_PHONES } from './data/ubuntu-touch.js';
import { guidedProvider } from './table.js';

export const ubuntuTouch = guidedProvider(
    {
        id: 'ubuntu-touch',
        name: 'Ubuntu Touch',
        family: 'linux',
        summary: () => _('A phone system by the UBports community, with its own apps and shell.'),
        homepage: 'https://ubuntu-touch.io/',
        guide: 'https://devices.ubuntu-touch.io/',
        installer: {
            name: 'UBports Installer',
            url: 'https://github.com/ubports/ubports-installer/releases',
        },
    },
    UBUNTU_TOUCH_PHONES,
    () => [_('The UBports Installer runs on the computer and asks for the firmware the phone needs first.')],
);
