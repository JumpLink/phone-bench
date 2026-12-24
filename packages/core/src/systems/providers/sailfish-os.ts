// Sailfish OS by Jolla. Guided: the images are sold in Jolla's shop or need an account.
//
// Phones: https://docs.sailfishos.org/Support/Supported_Devices/. Jolla names Sony's model numbers; the
// codenames are those of the LineageOS wiki, of Mobian (pdx213) and of Sony's open devices (pdx201).

import { _, fmt } from '../../i18n.js';
import { guidedProvider, phoneRows } from './table.js';

// The stock Android the phone has to run before the install.
const ANDROID: Readonly<Record<string, string>> = { pdx235: '13', pdx225: '13', pdx213: '11', pdx201: '11' };

export const sailfishOs = guidedProvider(
    {
        id: 'sailfish-os',
        name: 'Sailfish OS',
        family: 'linux',
        summary: () => _('A phone system from Finland, operated with gestures. It can run Android apps.'),
        homepage: 'https://sailfishos.org/',
        guide: 'https://docs.sailfishos.org/Support/Help_Articles/Managing_Sailfish_OS/Installing_Sailfish_OS/',
    },
    phoneRows([
        ['pdx235', 'Sony', 'Xperia 10 V', 'XQ-DC54'],
        ['pdx225', 'Sony', 'Xperia 10 IV', 'XQ-CC54'],
        ['pdx213', 'Sony', 'Xperia 10 III', 'XQ-BT52'],
        ['pdx201', 'Sony', 'Xperia 10 II', 'XQ-AU51', 'XQ-AU52'],
        ['kirin', 'Sony', 'Xperia 10', 'I3113', 'I3123', 'I4113', 'I4193'],
        ['mermaid', 'Sony', 'Xperia 10 Plus', 'I3213', 'I3223', 'I4213', 'I4293'],
        ['pioneer', 'Sony', 'Xperia XA2', 'H3113', 'H3123', 'H3133', 'H4113', 'H4133'],
        ['voyager', 'Sony', 'Xperia XA2 Plus', 'H3413', 'H4413', 'H4493'],
        ['discovery', 'Sony', 'Xperia XA2 Ultra', 'H3213', 'H3223', 'H4213', 'H4233'],
    ]),
    ({ codename }) => [
        _('Jolla supports certain model numbers only and sells a licence for the full system.'),
        fmt(_("The phone has to run Sony's own Android {version} first."), {
            version: ANDROID[codename] ?? '9',
        }),
    ],
);
