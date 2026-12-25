// What a USB id says about the device behind it.
//
// The USB state is the only reliable answer to "which mode is it in": RCM, DFU
// and EDL all show a black screen, and so does a phone that is switched off.

import { _ } from '../i18n.js';

export type ModeId =
    | 'rcm'
    | 'hekate'
    | 'switch-linux'
    | 'dfu'
    | 'recovery'
    | 'ios'
    | 'openiboot'
    | 'fastboot'
    | 'edl'
    | 'crashdump'
    | 'download'
    | 'android'
    | 'linux';

/** The ids of a device on the bus. */
export interface UsbIds {
    readonly vendorId: number;
    readonly productId: number;
}

export interface UsbMode {
    readonly id: ModeId;
    /** The profile of the device, when the id names one. `05c6:9008` is any Qualcomm phone. */
    readonly profile?: ProfileId;
}

export type ProfileId = 'switch' | 'iphone4' | 'oneplus6t' | 'mi10tpro' | 'htc-m7' | 'galaxy-s9';

const APPLE = 0x05ac;

const EXACT: Readonly<Record<string, UsbMode>> = {
    '0955:7321': { id: 'rcm', profile: 'switch' },
    '11ec:a7e3': { id: 'hekate', profile: 'switch' },
    '0955:7020': { id: 'switch-linux', profile: 'switch' },
    '05ac:1227': { id: 'dfu' },
    '05ac:1281': { id: 'recovery' },
    '0525:1280': { id: 'openiboot' },
    '18d1:d00d': { id: 'fastboot' },
    '18d1:4ee0': { id: 'fastboot' },
    // Sony's own id, with the blue light.
    '0fce:0dde': { id: 'fastboot' },
    '0bb4:0ff0': { id: 'fastboot', profile: 'htc-m7' },
    '05c6:9008': { id: 'edl' },
    '05c6:900e': { id: 'crashdump' },
    '04e8:685d': { id: 'download' },
    '18d1:4ee7': { id: 'android' },
    '18d1:d001': { id: 'linux' },
    '0525:a4a7': { id: 'linux' },
    '0525:a4a2': { id: 'linux' },
};

/** `05ac:1227`, the way lsusb writes it. */
export function usbIdText({ vendorId, productId }: UsbIds): string {
    const part = (value: number): string => value.toString(16).padStart(4, '0');
    return `${part(vendorId)}:${part(productId)}`;
}

/** The mode behind a USB id, or undefined for a device the bench does not know. */
export function usbMode(ids: UsbIds): UsbMode | undefined {
    const exact = EXACT[usbIdText(ids)];
    if (exact !== undefined) return exact;
    // iPhone, iPad and iPod under iOS: 0x1290 to 0x12af.
    if (ids.vendorId === APPLE && ids.productId >= 0x1290 && ids.productId <= 0x12af) return { id: 'ios' };
    return undefined;
}

/** The name of a mode for a person. */
export function modeName(id: ModeId): string {
    switch (id) {
        case 'rcm':
            return _('Recovery mode (RCM)');
        case 'hekate':
            return _('hekate, SD card shared');
        case 'switch-linux':
            return _('Linux on the Switch');
        case 'dfu':
            return _('DFU mode');
        case 'recovery':
            return _('Recovery mode');
        case 'ios':
            return _('iOS is running');
        case 'openiboot':
            return _('openiBoot console');
        case 'fastboot':
            return _('Fastboot');
        case 'edl':
            return _('Emergency download (EDL)');
        case 'crashdump':
            return _('CrashDump');
        case 'download':
            return _('Download mode');
        case 'android':
            return _('Android is running');
        case 'linux':
            return _('Linux is running');
    }
}

/** What the person sees on the device in this mode, and what that means. */
export function modeHint(id: ModeId): string {
    switch (id) {
        case 'rcm':
            return _('The screen stays black. That is normal: the console waits for a payload over USB.');
        case 'hekate':
            return _('hekate is running and shares the SD card with this computer.');
        case 'dfu':
            return _('The screen stays black. The phone waits for its first boot stage over USB.');
        case 'recovery':
            return _('The screen shows a cable and a computer. This is not DFU mode.');
        case 'openiboot':
            return _('The phone takes boot commands over USB.');
        case 'fastboot':
            return _(
                'The bootloader takes commands over USB. Do not press Power: it runs the selected entry.',
            );
        case 'edl':
            return _('The screen stays black. The processor waits for a loader over USB.');
        case 'crashdump':
            return _('The phone crashed and keeps its memory. A reset loses the last log.');
        case 'download':
            return _('The phone takes images over USB.');
        case 'switch-linux':
        case 'ios':
        case 'android':
        case 'linux':
            return _('The system on the device is running.');
    }
}
