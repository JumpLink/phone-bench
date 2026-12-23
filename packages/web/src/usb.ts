// The part of WebUSB this page uses, the Switch RCM device filter and the
// console state the page shows.
//
// The DOM types do not include WebUSB, so the shapes are declared here: only
// what this package calls, mirrored from the WebUSB specification, the same
// way @phone-bench/core mirrors the part of USBDevice its protocols need.

import { RCM_PRODUCT, RCM_USB_ID, RCM_VENDOR, _, fmt, usbIdText } from '@phone-bench/core';

/** One device as WebUSB describes it. */
export interface UsbIdentity {
    readonly vendorId: number;
    readonly productId: number;
    readonly productName?: string;
    readonly manufacturerName?: string;
    readonly serialNumber?: string;
}

export interface UsbInTransferResult {
    readonly status: string;
    readonly data?: DataView;
}

export interface UsbOutTransferResult {
    readonly status: string;
    readonly bytesWritten?: number;
}

/** The setup packet of a control transfer, as WebUSB takes it. */
export interface UsbControlTransferParameters {
    readonly requestType: 'standard' | 'class' | 'vendor' | 'reserved';
    readonly recipient: 'device' | 'interface' | 'endpoint' | 'other';
    readonly request: number;
    readonly value: number;
    readonly index: number;
}

/** The transfer half of WebUSB's USBDevice, as the RCM connection needs it. */
export interface RcmUsbDevice extends UsbIdentity {
    open(): Promise<void>;
    close(): Promise<void>;
    claimInterface(interfaceNumber: number): Promise<void>;
    releaseInterface(interfaceNumber: number): Promise<void>;
    transferIn(endpointNumber: number, length: number): Promise<UsbInTransferResult>;
    transferOut(endpointNumber: number, data: Uint8Array): Promise<UsbOutTransferResult>;
    controlTransferIn(setup: UsbControlTransferParameters, length: number): Promise<UsbInTransferResult>;
}

export interface UsbDeviceFilter {
    readonly vendorId?: number;
    readonly productId?: number;
    readonly classCode?: number;
    readonly subclassCode?: number;
    readonly protocolCode?: number;
}

/** The navigator.usb half of WebUSB. */
export interface UsbManager {
    requestDevice(options: { filters: readonly UsbDeviceFilter[] }): Promise<RcmUsbDevice>;
    getDevices(): Promise<RcmUsbDevice[]>;
    addEventListener(
        type: 'connect' | 'disconnect',
        listener: (event: { device: RcmUsbDevice }) => void,
    ): void;
}

/** The WebUSB manager of this browser, or undefined where there is none. */
export function usbManager(): UsbManager | undefined {
    if (typeof navigator === 'undefined') return undefined;
    return (navigator as Navigator & { usb?: UsbManager }).usb;
}

/** The requestDevice filter: a Tegra bootROM in RCM mode, nothing else. */
export function rcmDeviceFilter(): UsbDeviceFilter[] {
    return [{ vendorId: RCM_VENDOR, productId: RCM_PRODUCT }];
}

export function isRcmDevice(device: UsbIdentity): boolean {
    return device.vendorId === RCM_VENDOR && device.productId === RCM_PRODUCT;
}

/** `0955:7321`, the way the bench writes a USB id. */
export function usbId(device: UsbIdentity): string {
    return usbIdText(device);
}

/** What the page knows about the selected console, as one honest state. */
export type ConsoleState =
    | { readonly kind: 'unsupported' }
    | { readonly kind: 'none' }
    | { readonly kind: 'rcm' }
    | { readonly kind: 'other'; readonly usb: string };

export function consoleState(input: { supported: boolean; device?: UsbIdentity }): ConsoleState {
    if (!input.supported) return { kind: 'unsupported' };
    if (input.device === undefined) return { kind: 'none' };
    return isRcmDevice(input.device) ? { kind: 'rcm' } : { kind: 'other', usb: usbId(input.device) };
}

export function consoleStateText(state: ConsoleState): string {
    switch (state.kind) {
        case 'unsupported':
            return _(
                'WebUSB is not available in this browser. Use Chromium or Chrome in a secure context (https or localhost).',
            );
        case 'none':
            return _('No console connected.');
        case 'rcm':
            return fmt(_('Connected: Nintendo Switch in RCM mode ({usb}).'), { usb: RCM_USB_ID });
        case 'other':
            return fmt(
                _(
                    'The connected device is not in RCM mode ({usb}). Put the Switch into RCM mode and connect it again.',
                ),
                { usb: state.usb },
            );
    }
}

/** Why a permission may not survive a reconnect; the console has no serial number. */
export function permissionNote(): string {
    return _(
        'Chromium remembers your permission for this console. A Switch in RCM mode has no serial number, so the permission may not survive a re-enumeration: connect it again if it disappears.',
    );
}
