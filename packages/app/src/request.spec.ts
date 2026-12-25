import { describe, expect, it } from '@gjsify/unit';

import { UsageError } from '@phone-bench/core';

import { BusWatcher, busEntry } from './bus-watcher.js';
import { requestFromArgs } from './request.js';

const DEVICE = {
    name: '1-2',
    path: '/x',
    vendorId: 1,
    productId: 2,
    bus: 1,
    address: 7,
    serial: '',
    manufacturer: '',
    product: '',
};

export default async () => {
    await describe('a request from outside', async () => {
        await it('names a device, a combination and a reason', async () => {
            const request = requestFromArgs(['--guide', 'iphone4', 'dfu', 'I need DFU']);
            expect(request?.profile.name).toBe('iPhone 4');
            expect(request?.combo.goal).toBe('dfu');
            expect(request?.reason).toBe('I need DFU');
            expect(requestFromArgs([])).toBe(undefined);
            expect(requestFromArgs(['--guide', 'fp4', 'fastboot'])?.profile.name).toBe('Fairphone 4');
        });

        await it('is refused when the device does not have the combination', async () => {
            for (const args of [
                ['--guide', 'iphone4', 'rcm'],
                ['--guide', 'nothing', 'rcm'],
                ['--guide', 'switch'],
                ['switch'],
            ]) {
                let error: unknown;
                try {
                    requestFromArgs(args);
                } catch (caught) {
                    error = caught;
                }
                expect(error instanceof UsageError).toBe(true);
            }
        });
    });

    await describe('the bus watcher', async () => {
        await it('gives a new key to every new plug', async () => {
            expect(busEntry(DEVICE).key).toBe('1-2/7');
            expect(busEntry({ ...DEVICE, address: 8 }).key).toBe('1-2/8');
        });

        await it('shows an empty bench when the bus cannot be read', async () => {
            const watcher = new BusWatcher(() => {
                throw new Error('no USB');
            });
            let calls = 0;
            const release = watcher.subscribe(() => (calls += 1));
            watcher.start();
            watcher.stop();
            release();
            expect(calls).toBe(1);
            expect(watcher.devices.length).toBe(0);
        });
    });
};
