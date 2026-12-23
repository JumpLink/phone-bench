// The hardware-free tests of the web page: the device filter, the console
// state and its German texts, and the RCM connection over a fake WebUSB
// device. No browser and no console are needed.

import { describe, expect, it } from '@gjsify/unit';

import {
    RCM_PRODUCT,
    RCM_USB_ID,
    RCM_VENDOR,
    SEND_CHUNK_SIZE,
    STACK_COPY_LENGTH,
    UsageError,
    buildEnvelope,
    transferChunkCount,
} from '@phone-bench/core';

import { initI18n } from './i18n.js';
import { WebUsbRcm, injectPayload, progressText, triggerSetup } from './rcm.js';
import { consoleState, consoleStateText, isRcmDevice, permissionNote, rcmDeviceFilter } from './usb.js';
import type { UsbControlTransferParameters, UsbInTransferResult, UsbOutTransferResult } from './usb.js';

/** A WebUSB device that answers like an RCM bootROM and records what it got. */
class FakeRcmDevice {
    readonly vendorId: number;
    readonly productId: number;
    readonly productName = 'Nintendo Switch';
    readonly manufacturerName = 'Nintendo';
    readonly written: Uint8Array[] = [];
    trigger: { setup: UsbControlTransferParameters; length: number } | undefined;
    opened = false;
    claimed = false;

    constructor(vendorId = RCM_VENDOR, productId = RCM_PRODUCT) {
        this.vendorId = vendorId;
        this.productId = productId;
    }

    async open(): Promise<void> {
        this.opened = true;
    }

    async close(): Promise<void> {
        this.opened = false;
    }

    async claimInterface(): Promise<void> {
        this.claimed = true;
    }

    async releaseInterface(): Promise<void> {
        this.claimed = false;
    }

    async transferIn(): Promise<UsbInTransferResult> {
        return { status: 'ok', data: new DataView(new Uint8Array(16).fill(7).buffer) };
    }

    async transferOut(_endpoint: number, data: Uint8Array): Promise<UsbOutTransferResult> {
        this.written.push(data.slice());
        return { status: 'ok', bytesWritten: data.length };
    }

    controlTransferIn(setup: UsbControlTransferParameters, length: number): Promise<UsbInTransferResult> {
        this.trigger = { setup, length };
        // The real request never answers: the payload resets USB first.
        return new Promise<UsbInTransferResult>(() => undefined);
    }
}

/** Runs a function that must throw and reports the error's class name. */
async function thrownName(action: () => Promise<unknown>): Promise<string | undefined> {
    try {
        await action();
    } catch (error) {
        return error instanceof Error ? error.name : undefined;
    }
    return undefined;
}

/** Collects the translated result of each text builder. */
function texts(): (() => string)[] {
    return [
        () => consoleStateText({ kind: 'unsupported' }),
        () => consoleStateText({ kind: 'none' }),
        () => consoleStateText({ kind: 'rcm' }),
        () => consoleStateText({ kind: 'other', usb: '057e:3000' }),
        () => permissionNote(),
        () => progressText({ phase: 'device-id', done: 0, total: 1 }),
        () => progressText({ phase: 'upload', done: 3, total: 17 }),
        () => progressText({ phase: 'trigger', done: 17, total: 17 }),
    ];
}

export default async () => {
    await describe('the RCM device filter', async () => {
        await it('asks for the Tegra bootROM and nothing else', () => {
            expect(rcmDeviceFilter()).toStrictEqual([{ vendorId: RCM_VENDOR, productId: RCM_PRODUCT }]);
            expect(isRcmDevice({ vendorId: RCM_VENDOR, productId: RCM_PRODUCT })).toBe(true);
            expect(isRcmDevice({ vendorId: 0x057e, productId: 0x3000 })).toBe(false);
        });
    });

    await describe('the console state', async () => {
        await it('tells apart unsupported, absent, RCM and other devices', () => {
            expect(consoleState({ supported: false }).kind).toBe('unsupported');
            expect(consoleState({ supported: true }).kind).toBe('none');
            expect(
                consoleState({
                    supported: true,
                    device: { vendorId: RCM_VENDOR, productId: RCM_PRODUCT },
                }).kind,
            ).toBe('rcm');
            const other = consoleState({
                supported: true,
                device: { vendorId: 0x057e, productId: 0x3000 },
            });
            expect(other.kind).toBe('other');
            expect(consoleStateText(other)).toContain('057e:3000');
            expect(consoleStateText({ kind: 'rcm' })).toContain(RCM_USB_ID);
        });

        await it('has a German text for every state', () => {
            initI18n(['en']);
            const english = texts().map((text) => text());
            initI18n(['de']);
            const german = texts().map((text) => text());
            expect(german).not.toStrictEqual(english);
            for (const [index, text] of german.entries()) {
                expect(text).not.toBe(english[index]);
            }
            expect(german[1]).toBe('Keine Konsole verbunden.');
            initI18n(['en']);
        });
    });

    await describe('the stack-copy trigger', async () => {
        await it('uses the endpoint GET_STATUS path with a real wIndex', async () => {
            const device = new FakeRcmDevice();
            const connection = new WebUsbRcm(device);
            await connection.open();
            expect(device.opened).toBe(true);
            expect(device.claimed).toBe(true);
            await connection.readDeviceId();
            expect(await connection.trigger(STACK_COPY_LENGTH)).toBe(0);
            expect(device.trigger?.length).toBe(STACK_COPY_LENGTH);
            expect(device.trigger?.setup).toStrictEqual(triggerSetup());
            expect(device.trigger?.setup.requestType).toBe('standard');
            expect(device.trigger?.setup.recipient).toBe('endpoint');
            expect(device.trigger?.setup.request).toBe(0);
            expect(device.trigger?.setup.index).toBe(1);
        });

        await it('refuses a length that is not the stack copy', async () => {
            const connection = new WebUsbRcm(new FakeRcmDevice());
            expect(await thrownName(() => connection.trigger(0x1000))).toBe(UsageError.name);
        });
    });

    await describe('the payload upload', async () => {
        await it('sends exactly the core envelope and triggers it', async () => {
            const device = new FakeRcmDevice();
            const payload = new TextEncoder().encode('payload');
            const result = await injectPayload(device, payload, { settle: async () => undefined });
            const envelope = buildEnvelope(payload);
            expect(result.deviceIdBytes).toBe(16);
            expect(result.chunks).toBe(transferChunkCount(envelope));
            expect(result.writtenBytes).toBe(envelope.length);
            expect(result.urbStatus).toBe(0);
            expect(device.written.length).toBe(transferChunkCount(envelope));
            expect(device.written[0]?.length).toBe(SEND_CHUNK_SIZE);
            const joined = new Uint8Array(device.written.reduce((sum, chunk) => sum + chunk.length, 0));
            let offset = 0;
            for (const chunk of device.written) {
                joined.set(chunk, offset);
                offset += chunk.length;
            }
            expect(joined).toStrictEqual(envelope);
            expect(device.trigger?.length).toBe(STACK_COPY_LENGTH);
            expect(device.opened).toBe(false);
        });

        await it('refuses a device that is not in RCM mode', async () => {
            const notRcm = new FakeRcmDevice(0x057e, 0x3000);
            expect(
                await thrownName(() =>
                    injectPayload(notRcm, new Uint8Array([1]), { settle: async () => undefined }),
                ),
            ).toBe(UsageError.name);
        });
    });
};
