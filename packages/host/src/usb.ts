// The devices the bench finds on the bus.
//
// WHAT THIS IS. The @gjsify/webusb package enumerates the kernel's USB
// devices, but it knows nothing about Apple: it does not know that a
// device with a DFU serial is a device the bench can work with. That
// knowledge is here, and the two facts the bench needs are: WHICH device
// is the one it is looking for, and whether the device can be opened right
// now.
//
// WHY THE ECID. A reset makes a device re-enumerate, and it comes back
// with a new device number and a new usbdevfs node. The ECID in the serial
// does not change — it is the device's identity — so the chain finds its
// device again by the ECID.
//
// WHY THE "OPENABLE" PROBE. After a reset the device is in the
// enumeration before udev has granted access to its node. Opening it then
// fails with a permission error, and a program that gives up there loses
// the device even though it came back. The probe opens and closes the
// device: if that works, the node is there and it is ours.

import { createUsb, hasUsbBackend } from '@gjsify/webusb';

import {
    APPLE_VENDOR_ID,
    DFU_PRODUCT_ID,
    OPENIBOOT_PRODUCT_ID,
    OPENIBOOT_VENDOR_ID,
    RECOVERY_PRODUCT_ID,
    BenchError,
    _,
    parseDfuSerial,
} from '@phone-bench/core';
import type { DfuDevice } from '@phone-bench/core';

/** The USB namespace the bench enumerates. */
export interface UsbNamespace {
    getDevices(): Promise<DfuDevice[]>;
}

/**
 * The machine's WebUSB backend, or the honest error when it did not load.
 *
 * @gjsify/webusb's createUsb() hands out a backend whose getDevices() answers
 * an empty list while the native GjsifyUsb namespace failed to import: the
 * loader swallows the error. A missing backend then looks like an empty bus,
 * and the tool reports a missing device that stands right there. Ask
 * hasUsbBackend() first, so the caller hears about the backend instead.
 *
 * Workaround; fixed upstream in gjsify: loadNativeNamespace() must surface
 * the failed import instead of answering an empty list
 * (packages/web/webusb/src/linux-usb.ts) — drop this once that has landed.
 */
export async function openUsbBackend(
    hasBackend: () => Promise<boolean> = hasUsbBackend,
): Promise<UsbNamespace> {
    if (!(await hasBackend())) throw new BenchError(_('no WebUSB backend'));
    return (await createUsb()) as unknown as UsbNamespace;
}

/**
 * Finds Apple's DFU or recovery device with a given ECID.
 *
 * It finds ONLY Apple's own modes: 05ac:1227 (DFU) and 05ac:1281
 * (recovery). The openiBoot console is not one of them — it is the END of
 * the chain, and a stale one from an earlier run must not be picked up as
 * the device the chain works on.
 *
 * An empty ECID matches the FIRST device: the caller has not read the
 * serial yet and has nothing to match on.
 */
export async function findAppleDevice(usb: UsbNamespace, ecid: string): Promise<DfuDevice | undefined> {
    const found = (await usb.getDevices()).filter(
        (candidate) =>
            candidate.vendorId === APPLE_VENDOR_ID &&
            (candidate.productId === DFU_PRODUCT_ID || candidate.productId === RECOVERY_PRODUCT_ID),
    );
    if (found.length === 0) return undefined;
    if (ecid === '') return found[0];
    const wanted = ecid.toLowerCase();
    return found.find((candidate) => {
        const identity = parseDfuSerial(candidate.serialNumber);
        return (identity.ecid ?? '').toLowerCase() === wanted;
    });
}

/**
 * Finds the openiBoot console.
 *
 * It comes up a moment after the jump to openiBoot, so the caller waits
 * for it rather than expecting it to be there already.
 */
export async function findOibConsole(usb: UsbNamespace): Promise<DfuDevice | undefined> {
    return (await usb.getDevices()).find(
        (candidate) =>
            candidate.vendorId === OPENIBOOT_VENDOR_ID && candidate.productId === OPENIBOOT_PRODUCT_ID,
    );
}

/**
 * Whether the device can be opened right now.
 *
 * The probe opens the device and closes it again. A device that is in the
 * enumeration but whose node is not yet ours fails to open — and the
 * caller waits and asks again.
 */
export async function isOpenable(device: DfuDevice): Promise<boolean> {
    try {
        await device.open();
        await device.close();
        return true;
    } catch {
        return false;
    }
}

/**
 * Waits for the device to come back after a reset.
 *
 * It looks for the device by its ECID and waits for it to be openable,
 * because the enumeration comes before udev's grant.
 */
export async function waitForDevice(
    usb: UsbNamespace,
    ecid: string,
    timeoutMs: number,
    sleep: (milliseconds: number) => Promise<void>,
): Promise<DfuDevice | undefined> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const found = await findAppleDevice(usb, ecid);
        if (found !== undefined && (await isOpenable(found))) return found;
        if (Date.now() >= deadline) return undefined;
        await sleep(250);
    }
}
