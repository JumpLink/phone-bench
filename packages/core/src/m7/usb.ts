// Where the HTC One M7 is, as its USB identity tells it.

import { _ } from '../i18n.js';

/** What the bus says about one device. */
export interface UsbLabels {
    readonly name: string;
    readonly vendorId: number;
    readonly productId: number;
    readonly manufacturer: string;
    readonly product: string;
}

/** Where the phone is: `linux` (our gadget), `fastboot` (HBOOT), `qdl`, or `absent`. */
export interface M7UsbState {
    readonly state: 'linux' | 'fastboot' | 'qdl' | 'absent';
    readonly usb: string | null;
    readonly tty: string | null;
    readonly kernel?: string;
    readonly note?: string;
}

const isId = (device: UsbLabels, vendorId: number, productId: number): boolean =>
    device.vendorId === vendorId && device.productId === productId;

/**
 * Finds the phone among the devices of the bus.
 *
 * Every Linux serial gadget has the ids 0525:a4a7, so the labels decide: the
 * manufacturer names the kernel and the UDC driver, and only the M7 has
 * ci_hdrc_msm here. QDL (05c6:9008) is Qualcomm's emergency loader and looks
 * the same for every Qualcomm phone, so it is reported, never acted on.
 */
export function m7UsbState(
    devices: readonly UsbLabels[],
    ttyOf: (device: UsbLabels) => string | null,
): M7UsbState {
    let found: M7UsbState = { state: 'absent', usb: null, tty: null };
    for (const device of devices) {
        if (
            isId(device, 0x0525, 0xa4a7) &&
            device.product === 'Gadget Serial v2.4' &&
            device.manufacturer.includes('with ci_hdrc_msm')
        ) {
            return {
                state: 'linux',
                usb: device.name,
                kernel: device.manufacturer.split(' with ')[0] as string,
                tty: ttyOf(device),
            };
        }
        if (isId(device, 0x0bb4, 0x0ff0)) {
            found = { state: 'fastboot', usb: device.name, tty: null };
        } else if (isId(device, 0x05c6, 0x9008) && found.state === 'absent') {
            found = {
                state: 'qdl',
                usb: device.name,
                tty: null,
                note: _('Qualcomm emergency loader; cannot tell which phone it is'),
            };
        }
    }
    return found;
}
