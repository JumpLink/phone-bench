// The openiBoot console session: the port of the OibTests session case,
// against a fake console device.

import { describe, expect, it } from '@gjsify/unit';

import { OIB_RECV_ENDPOINT, OIB_SEND_ENDPOINT } from '@phone-bench/core';
import type { OibDevice } from '@phone-bench/core';

import { oibSession, parseAddress } from './apple-oib.js';

/** A console that records what was written and has nothing to say. */
class FakeConsole implements OibDevice {
    readonly vendorId = 0x0525;
    readonly productId = 0x1280;
    readonly writes: { endpoint: number; data: Uint8Array }[] = [];
    opened = 0;
    closed = 0;

    async open(): Promise<void> {
        this.opened++;
    }
    async close(): Promise<void> {
        this.closed++;
    }
    async claimInterface(): Promise<void> {}
    async releaseInterface(): Promise<void> {}
    async transferIn() {
        return { data: undefined, status: 'ok' as const };
    }
    async transferOut(endpointNumber: number, data: BufferSource) {
        const view =
            data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        this.writes.push({ endpoint: endpointNumber, data: view });
        return { bytesWritten: view.length, status: 'ok' as const };
    }
}

export default async () => {
    await describe('the openiBoot console session', async () => {
        await it('sends files, commands and the jump in order', async () => {
            const console_ = new FakeConsole();
            const record = await oibSession(
                {
                    files: [{ path: 'stub.bin', address: '0x0d000000' }],
                    commands: ['version'],
                    jump: '0x0d000000',
                },
                {
                    usb: { getDevices: async () => [console_ as never] },
                    discoverOibDevices: () => [
                        { sysfsName: '1-9', bus: 1, address: 95, vendor: 0x0525, product: 0x1280 },
                    ],
                    readFile: () => new Uint8Array([1, 2, 3, 4]),
                },
            );
            const decoder = new TextDecoder();
            const lines = console_.writes
                .filter((write) => write.endpoint === OIB_SEND_ENDPOINT)
                .map((write) => decoder.decode(write.data));
            expect(lines).toStrictEqual([
                'sendfile 0x0d000000 4\n',
                '\u0001\u0002\u0003\u0004',
                'version\n',
                'go 0x0d000000\n',
            ]);
            expect(record.usb).toEqual('1-9');
            expect(record.usb_id).toEqual('0525:1280');
            expect(record.sent).toStrictEqual([
                { path: 'stub.bin', address: 0x0d000000, bytes: 4 },
                { jumped: 0x0d000000 },
            ]);
            expect(console_.opened).toEqual(1);
            expect(console_.closed).toEqual(1);
            expect(OIB_RECV_ENDPOINT).toEqual(0x81);
        });

        await it('refuses when no console is there', async () => {
            let raised: unknown;
            try {
                await oibSession({}, { usb: { getDevices: async () => [] }, discoverOibDevices: () => [] });
            } catch (error) {
                raised = error;
            }
            expect(String(raised)).toContain('openiBoot console');
        });

        await it('says the backend is missing, not that no console is there', async () => {
            let raised: unknown;
            try {
                await oibSession(
                    {},
                    {
                        // The night of 2 January: the console stood on the bus and
                        // sysfs showed it, but the native backend had not loaded,
                        // which gjsify reports as an empty bus.
                        hasUsbBackend: async () => false,
                        discoverOibDevices: () => [
                            { sysfsName: '1-9', bus: 1, address: 95, vendor: 0x0525, product: 0x1280 },
                        ],
                    },
                );
            } catch (error) {
                raised = error;
            }
            expect(String(raised)).toContain('no WebUSB backend');
        });

        await it('parses decimal and hexadecimal addresses', () => {
            expect(parseAddress('0x10000000')).toEqual(0x10000000);
            expect(parseAddress(16)).toEqual(16);
            let raised: unknown;
            try {
                parseAddress('nope');
            } catch (error) {
                raised = error;
            }
            expect(String(raised)).toContain('not an address');
        });
    });
};
