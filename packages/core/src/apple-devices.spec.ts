// The device records and the two waits: the port of test_apple.py's
// DeviceRecordTests, WaitTests and WatchTests.
//
// The serials are the real ones from the Python test file. The lockdown read
// and the lease are seams here, so nothing touches ideviceinfo or a lock.

import { describe, expect, it } from '@gjsify/unit';

import {
    MAX_WAIT_SECONDS,
    POLL_SECONDS,
    AppleDeviceError,
    appleDeviceState,
    appleDeviceUsbId,
    appleDeviceUsbfsPath,
    deviceRecord,
    modeLabel,
    selectDfu,
    statusRecord,
    waitForDfu,
    watch,
} from './apple-devices.js';
import type { AppleDevice, AppleDeviceRecord, AppleState } from './apple-devices.js';
import { UsageError } from './errors.js';

const IPHONE4_DFU =
    'CPID:8930 CPRV:20 CPFM:03 SCEP:03 BDID:00 ECID:00A2F90E40D2E2CE IBFL:3C SRTG:[iBoot-574.4]';
const PWNED_DFU = `PWND:[SHAtter] ${IPHONE4_DFU}`;
const LLB_DFU = 'CPID:8930 CPRV:20 CPFM:03 SCEP:03 BDID:00 ECID:00A2F90E40D2E2CE IBFL:3C SRTG:[LLB-574.4]';

/** One Apple device as sysfs would report it. */
function usbDevice(serial: string, product = '1227', name = '1-3', address = 67): AppleDevice {
    return { sysfsName: name, bus: 1, address, vendor: 0x05ac, product, serial };
}

/** A record with the fields the watch tests set. */
function record(
    state: AppleState,
    options: { serial?: string; pwned?: string | null; usb?: string; number?: number } = {},
): AppleDeviceRecord {
    const serial = options.serial ?? IPHONE4_DFU;
    return {
        state,
        usb: options.usb ?? '1-9',
        number: options.number ?? 81,
        usb_id: `05ac:${state === 'dfu' ? '1227' : state === 'recovery' ? '1281' : '1297'}`,
        lease: null,
        dfu: state === 'dfu' ? { SRTG: 'iBoot-574.4' } : undefined,
        secure_rom: state === 'dfu',
        pwned: options.pwned ?? null,
        exploit: { name: null, implemented: false },
        next_step: null,
        ...(state === 'normal'
            ? { ios: { model: 'iPhone 4 (GSM)', product: null, version: '7.1.2', build: null, board: null } }
            : {}),
        ...(serial === '' ? {} : {}),
    };
}

/** A clock that hands out the next number of a fixed list. */
function ticking(values: readonly number[], fallback = 9): () => number {
    let index = 0;
    return () => values[index++] ?? fallback;
}

export default async () => {
    await describe('the device record', async () => {
        await it('reads an iOS device model without pairing and never keeps the serial', async () => {
            const seen: string[] = [];
            const device = usbDevice('0'.repeat(40), '1297', '1-9', 9);
            const record = deviceRecord(device, {
                lockdown: (udid) => {
                    seen.push(udid);
                    return {
                        HardwareModel: 'N90AP',
                        ProductVersion: '7.1.2',
                        SerialNumber: 'secret',
                        ProductType: 'iPhone3,1',
                    };
                },
            });
            expect(seen).toStrictEqual(['0'.repeat(40)]);
            expect(record.state).toStrictEqual('normal');
            expect(record.ios).toStrictEqual({
                product: 'iPhone3,1',
                version: '7.1.2',
                build: null,
                board: 'N90AP',
                model: 'iPhone 4 (GSM)',
            });
            expect(record.next_step).toStrictEqual('enter_dfu');
            expect(JSON.stringify(record).includes('secret')).toStrictEqual(false);
        });

        await it('is ready for the exploit on SecureROM DFU', async () => {
            const record = deviceRecord(usbDevice(IPHONE4_DFU));
            expect(record.exploit).toStrictEqual({ name: 'shatter', implemented: true });
            expect(record.next_step).toStrictEqual('exploit');
            expect(record.soc).toStrictEqual('S5L8930 (A4)');
            expect(record.lease).toStrictEqual(null);
        });

        await it('waits for a payload on pwned DFU', async () => {
            const record = deviceRecord(usbDevice(PWNED_DFU));
            expect(record.pwned).toStrictEqual('shatter');
            expect(record.next_step).toStrictEqual('boot_payload');
        });

        await it('asks for DFU again on LLB DFU', async () => {
            const record = deviceRecord(usbDevice(LLB_DFU));
            expect(record.secure_rom).toStrictEqual(false);
            expect(record.next_step).toStrictEqual('enter_dfu');
        });

        await it('reports checkm8 on newer chips as not implemented', async () => {
            const record = deviceRecord(usbDevice('CPID:8960 SRTG:[iBoot-3315.0.0.1.29]', '1227', '1-4'));
            expect(record.exploit).toStrictEqual({ name: 'checkm8', implemented: false });
            expect(record.next_step).toStrictEqual(null);
        });

        await it('takes the lease hook for its lease field', async () => {
            const record = deviceRecord(usbDevice(IPHONE4_DFU), { lease: (id) => `holder of ${id}` });
            expect(record.lease).toStrictEqual('holder of apple-dfu-1-3');
        });
    });

    await describe('the USB facts of a device', async () => {
        await it('names the mode, the USB id and the usbdevfs node', async () => {
            expect(appleDeviceState(usbDevice('', '1227'))).toStrictEqual('dfu');
            expect(appleDeviceState(usbDevice('', '1281'))).toStrictEqual('recovery');
            expect(appleDeviceState(usbDevice('', '1297'))).toStrictEqual('normal');
            expect(appleDeviceUsbId(usbDevice('', '1227'))).toStrictEqual('05ac:1227');
            expect(appleDeviceUsbfsPath(usbDevice('', '1227', '1-9', 67))).toStrictEqual(
                '/dev/bus/usb/001/067',
            );
        });
    });

    await describe('the wait for DFU', async () => {
        await it('follows the states until DFU and reports them', async () => {
            const states: AppleDevice[][] = [
                [],
                [usbDevice('', '1297', '1-9', 66)],
                [usbDevice('', '1281', '1-9', 67)],
                [usbDevice(IPHONE4_DFU, '1227', '1-9', 68)],
            ];
            const seen: string[] = [];
            const result = await waitForDfu(30, {
                discover: () =>
                    states.length > 1 ? (states.shift() as AppleDevice[]) : (states[0] as AppleDevice[]),
                clock: ticking([0, 0, 0.25, 0.5, 0.75, 0.75]),
                sleep: () => {},
                onChange: (state) => seen.push(state),
            });
            expect(appleDeviceState(result.device)).toStrictEqual('dfu');
            expect(result.wait.states).toStrictEqual([
                'absent',
                'normal@05ac:1297',
                'recovery@05ac:1281',
                'dfu@05ac:1227',
            ]);
            expect(seen).toStrictEqual(result.wait.states);
        });

        await it('times out, bounds the timeout and refuses two DFU devices', async () => {
            let raised: unknown;
            try {
                await waitForDfu(1, { discover: () => [], clock: ticking([0, 0.4, 1.2]), sleep: () => {} });
            } catch (error) {
                raised = error;
            }
            expect(raised instanceof AppleDeviceError).toStrictEqual(true);
            expect(String(raised)).toContain('within 1 seconds');

            raised = undefined;
            try {
                await waitForDfu(0, { discover: () => [], clock: () => 0, sleep: () => {} });
            } catch (error) {
                raised = error;
            }
            expect(raised instanceof UsageError).toStrictEqual(true);
            expect(String(raised)).toContain('between 1 and');

            const two = [usbDevice(IPHONE4_DFU, '1227', '1-3'), usbDevice(PWNED_DFU, '1227', '1-5')];
            raised = undefined;
            try {
                await waitForDfu(5, { discover: () => two, clock: () => 0, sleep: () => {} });
            } catch (error) {
                raised = error;
            }
            expect(String(raised)).toContain('multiple');
            expect(selectDfu(two, { port: '1-5' }).sysfsName).toStrictEqual('1-5');
            expect(POLL_SECONDS).toBeLessThan(MAX_WAIT_SECONDS);
        });
    });

    await describe('the watch', async () => {
        await it('names the mode and what it means', async () => {
            expect(modeLabel(record('normal'))).toContain('iOS is running, not DFU mode');
            expect(modeLabel(record('recovery'))).toContain('Apple logo, not DFU mode');
            expect(modeLabel(record('dfu'))).toContain(
                'SecureROM iBoot-574.4, not pwned: ready for the bootrom exploit',
            );
            expect(modeLabel(record('dfu', { pwned: 'shatter' }))).toContain('pwned (shatter)');
        });

        await it('reports every change and stops at the target', async () => {
            const frames: AppleDeviceRecord[][] = [
                [record('normal', { number: 70 })],
                [],
                [record('recovery', { number: 71 })],
                [record('dfu', { number: 72 })],
                [record('dfu', { pwned: 'shatter', number: 73 })],
            ];
            const seen: AppleDeviceRecord[][] = [];
            const result = await watch('pwned', 30, {
                read: () => ({
                    devices:
                        frames.length > 1
                            ? (frames.shift() as AppleDeviceRecord[])
                            : (frames[0] as AppleDeviceRecord[]),
                }),
                clock: ticking([0, 0, 0.5, 1.0, 1.5, 2.0, 2.5]),
                onChange: (devices) => seen.push([...devices]),
            });
            expect(result.reached).toStrictEqual(true);
            expect(seen.map((frame) => frame.length)).toStrictEqual([1, 0, 1, 1, 1]);
            expect(result.devices[0]?.pwned).toStrictEqual('shatter');
        });

        await it('means a new device number by fresh DFU', async () => {
            const frames: AppleDeviceRecord[][] = [
                [record('dfu', { number: 81 })],
                [record('dfu', { number: 81 })],
                [record('dfu', { number: 82 })],
            ];
            const result = await watch('fresh_dfu', 30, {
                read: () => ({
                    devices:
                        frames.length > 1
                            ? (frames.shift() as AppleDeviceRecord[])
                            : (frames[0] as AppleDeviceRecord[]),
                }),
                clock: () => 0,
            });
            expect(result.devices[0]?.number).toStrictEqual(82);
        });

        await it('times out and refuses unknown targets and bad timeouts', async () => {
            const result = await watch('dfu', 2, {
                read: () => ({ devices: [] }),
                clock: ticking([0, 3, 3]),
            });
            expect(result.reached).toStrictEqual(false);

            let raised: unknown;
            try {
                await watch('ios' as never, 10, { read: () => ({ devices: [] }), clock: () => 0 });
            } catch (error) {
                raised = error;
            }
            expect(raised instanceof UsageError).toStrictEqual(true);
            expect(String(raised)).toContain('watch target');

            raised = undefined;
            try {
                await watch('dfu', 0, { read: () => ({ devices: [] }), clock: () => 0 });
            } catch (error) {
                raised = error;
            }
            expect(String(raised)).toContain('between 1 and');
        });
    });

    await describe('the status', async () => {
        await it('is one record per device', async () => {
            const record = statusRecord([usbDevice(IPHONE4_DFU)], { lockdown: () => ({}) });
            expect(record.devices.length).toStrictEqual(1);
            expect(record.devices[0]?.state).toStrictEqual('dfu');
        });
    });
};
