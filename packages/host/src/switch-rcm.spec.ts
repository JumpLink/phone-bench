// The hardware-free tests of the host's RCM layer.
//
// WHAT IS TESTED HERE. The sysfs discovery, the payload file checks, the
// WebUSB connection's shape and the injection flow with its lease. The USB
// itself is a fake: no console is opened.
//
// The cases are the Python prototype's test_phone_bench.py, where the
// subject still exists in GJS. The URB plumbing (submit, discard, reap, the
// persistent ioctl buffer) moved into the native @gjsify/webusb backend, so
// those cases have no counterpart here; the setup packet they pinned is
// checked below against the fake device.

import { describe, expect, it, vi } from '@gjsify/unit';
import GLib from 'gi://GLib';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, fstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { USBDevice } from '@gjsify/webusb';

import type { RcmConnection } from '@phone-bench/core';
import {
    HEKATE_BOOT_CFG_OFFSET,
    HEKATE_BOOT_CFG_SIZE,
    PAYLOAD_OFFSET,
    SEND_CHUNK_SIZE,
    STACK_COPY_LENGTH,
    USB_TIMEOUT_MS,
    sha256Hex,
} from '@phone-bench/core';

import { leaseHolder } from './lease.js';
import {
    WebUsbRcm,
    controllerDriver,
    discoverRcmDevices,
    readPayload,
    requireSupportedController,
    runInjection,
} from './switch/rcm.js';
import type { PayloadStat, RcmDevice } from './switch/rcm.js';

/** Expects `build` to throw an error whose class name is `name` (the matcher takes only Error itself). */
function throwsNamed(build: () => unknown, name: string): void {
    let caught: unknown;
    try {
        build();
    } catch (error) {
        caught = error;
    }
    expect(caught instanceof Error ? caught.name : undefined).toBe(name);
}

/** A sysfs tree with USB devices in it. */
class UsbFixture {
    readonly root: string;
    readonly inventory: string;

    constructor(root: string) {
        this.root = root;
        this.inventory = join(root, 'usb-devices');
        mkdirSync(this.inventory);
    }

    device(
        name = '1-2',
        options: {
            bus?: number;
            address?: number;
            portPath?: string;
            vendor?: number;
            product?: number;
            controller?: string | null;
            charDevice?: [number, number];
        } = {},
    ): RcmDevice {
        const controller = options.controller ?? null;
        let parent = this.inventory;
        if (controller !== null) {
            parent = join(this.root, 'controller', 'usb1');
            mkdirSync(parent, { recursive: true });
            symlinkSync(controller, join(this.root, 'controller', 'driver'));
        }
        const entry = join(parent, name);
        mkdirSync(entry);
        const values: Record<string, string> = {
            idVendor: (options.vendor ?? 0x0955).toString(16).padStart(4, '0'),
            idProduct: (options.product ?? 0x7321).toString(16).padStart(4, '0'),
            busnum: String(options.bus ?? 1),
            devnum: String(options.address ?? 3),
            devpath: options.portPath ?? '2',
            dev: (options.charDevice ?? [189, 131]).join(':'),
        };
        for (const [attribute, value] of Object.entries(values)) {
            writeFileSync(join(entry, attribute), `${value}\n`);
        }
        return {
            sysfsName: name,
            sysfsPath: entry,
            portPath: values.devpath as string,
            bus: options.bus ?? 1,
            address: options.address ?? 3,
            vendor: options.vendor ?? 0x0955,
            product: options.product ?? 0x7321,
            controller: controllerDriver(entry),
            charDevice: options.charDevice ?? [189, 131],
        };
    }
}

/** Runs `work` in a fresh directory that is also $XDG_RUNTIME_DIR. */
async function inDirectory(work: (directory: string) => Promise<void> | void): Promise<void> {
    const directory = mkdtempSync(join(tmpdir(), 'phone-bench-switch-rcm-'));
    const previous = GLib.getenv('XDG_RUNTIME_DIR');
    GLib.setenv('XDG_RUNTIME_DIR', directory, true);
    try {
        await work(directory);
    } finally {
        if (previous === null) GLib.unsetenv('XDG_RUNTIME_DIR');
        else GLib.setenv('XDG_RUNTIME_DIR', previous, true);
        rmSync(directory, { recursive: true, force: true });
    }
}

/** The connection side of an injection; it keeps what went out. */
class FakeConnection implements RcmConnection {
    readonly chunks: Uint8Array[] = [];
    triggerLength: number | undefined;
    closed = false;

    async readDeviceId(): Promise<Uint8Array> {
        return new TextEncoder().encode('0123456789abcdef');
    }

    async writeChunk(data: Uint8Array): Promise<void> {
        if (data.length !== SEND_CHUNK_SIZE) throw new Error('test connection requires full chunks');
        this.chunks.push(data);
    }

    async trigger(length: number): Promise<number> {
        this.triggerLength = length;
        return -19;
    }

    async close(): Promise<void> {
        this.closed = true;
    }
}

/** The part of USBDevice the RCM connection uses. */
class FakeUsb {
    readonly calls: string[] = [];
    readonly transfers: { endpoint: number; length: number; text?: string }[] = [];
    readonly control: {
        requestType: string;
        recipient: string;
        request: number;
        value: number;
        index: number;
        length: number;
    }[] = [];
    received: Uint8Array = Uint8Array.from({ length: 16 }, (_, index) => index);
    written = SEND_CHUNK_SIZE;
    abortStatus = -19;

    async open(): Promise<void> {
        this.calls.push('open');
    }
    async close(): Promise<void> {
        this.calls.push('close');
    }
    async claimInterface(interfaceNumber: number): Promise<void> {
        this.calls.push(`claim ${interfaceNumber}`);
    }
    async releaseInterface(interfaceNumber: number): Promise<void> {
        this.calls.push(`release ${interfaceNumber}`);
    }
    async transferIn(endpoint: number, length: number): Promise<{ data: DataView; status: 'ok' }> {
        this.transfers.push({ endpoint, length });
        const data = this.received;
        return { data: new DataView(data.buffer, data.byteOffset, data.byteLength), status: 'ok' };
    }
    async transferOut(endpoint: number, data: Uint8Array): Promise<{ bytesWritten: number; status: 'ok' }> {
        this.transfers.push({ endpoint, length: data.length, text: new TextDecoder().decode(data) });
        return { bytesWritten: this.written, status: 'ok' };
    }
    async controlTransferInAbort(
        setup: { requestType: string; recipient: string; request: number; value: number; index: number },
        length: number,
    ): Promise<{ status: number; actualLength: number }> {
        this.control.push({ ...setup, length });
        return { status: this.abortStatus, actualLength: STACK_COPY_LENGTH };
    }
}

const asDevice = (fake: FakeUsb): USBDevice => fake as unknown as USBDevice;

/** hekate's version block behind the boot config, as a payload has it. */
function fakeHekate(): Uint8Array {
    const payload = new Uint8Array(HEKATE_BOOT_CFG_OFFSET + HEKATE_BOOT_CFG_SIZE + 8 + 64);
    payload.fill(0x11, 0, HEKATE_BOOT_CFG_OFFSET);
    payload.set(new TextEncoder().encode('ICTC6551'), HEKATE_BOOT_CFG_OFFSET + HEKATE_BOOT_CFG_SIZE);
    return payload;
}

export default async () => {
    await describe('RCM discovery', async () => {
        await it('finds only RCM devices and uses the USB topology as identity', () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-switch-discovery-'));
            try {
                const fixture = new UsbFixture(root);
                const expected = fixture.device('1-2.3', { portPath: '2.3' });
                fixture.device('2-2.3', { bus: 2, address: 7, portPath: '2.3', charDevice: [189, 263] });
                fixture.device('1-9', { vendor: 0x8087, product: 0x0026 });
                const devices = discoverRcmDevices(fixture.inventory);
                expect(devices.map((device) => device.sysfsName)).toStrictEqual(['1-2.3', '2-2.3']);
                expect(devices[0]?.portPath).toBe(expected.portPath);
                expect(devices[0]?.charDevice).toStrictEqual([189, 131]);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it('never takes a phone USB mode for an RCM console', () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-switch-modes-'));
            try {
                const fixture = new UsbFixture(root);
                const phoneModes: [number, number][] = [
                    [0x18d1, 0xd001],
                    [0x18d1, 0xd00d],
                    [0x05c6, 0x900e],
                    [0x05c6, 0x9008],
                    [0x0525, 0xa4a7],
                ];
                phoneModes.forEach(([vendor, product], index) => {
                    fixture.device(`1-${index + 2}`, { address: index + 2, vendor, product });
                });
                const console = fixture.device('1-9', { address: 9 });
                expect(discoverRcmDevices(fixture.inventory).map((device) => device.sysfsName)).toStrictEqual(
                    [console.sysfsName],
                );
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it('fails closed on incomplete sysfs data of a matching device', () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-switch-incomplete-'));
            try {
                const entry = join(root, 'usb-devices', '1-2');
                mkdirSync(entry, { recursive: true });
                writeFileSync(join(entry, 'idVendor'), '0955\n');
                writeFileSync(join(entry, 'idProduct'), '7321\n');
                expect(() => discoverRcmDevices(join(root, 'usb-devices'))).toThrow(/incomplete sysfs data/);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it('finds the controller driver above the root hub', () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-switch-controller-'));
            try {
                const fixture = new UsbFixture(root);
                const device = fixture.device('1-2', { controller: 'xhci_hcd' });
                expect(controllerDriver(device.sysfsPath)).toBe('xhci_hcd');
                requireSupportedController(device);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it('rejects an unknown controller', () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-switch-nocontroller-'));
            try {
                const fixture = new UsbFixture(root);
                const device = fixture.device();
                expect(() => requireSupportedController(device)).toThrow(/xHCI or dwc_otg/);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });
    });

    await describe('the payload file', async () => {
        await it('rejects a non-regular, an empty and an oversized file', () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-switch-payload-'));
            try {
                throwsNamed(() => readPayload(root), 'UsageError');
                const empty = join(root, 'empty.bin');
                writeFileSync(empty, '');
                throwsNamed(() => readPayload(empty), 'UsageError');
                const large = join(root, 'large.bin');
                writeFileSync(large, new Uint8Array(0x1fd59));
                throwsNamed(() => readPayload(large), 'UsageError');
                const valid = join(root, 'valid.bin');
                writeFileSync(valid, 'payload');
                expect(readPayload(valid)).toStrictEqual(new TextEncoder().encode('payload'));
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it('rejects a file that changed during the read', () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-switch-changed-'));
            try {
                const payload = join(root, 'payload.bin');
                writeFileSync(payload, 'before');
                let calls = 0;
                const stat = (fd: number): PayloadStat => {
                    const real = fstatSync(fd, { bigint: true });
                    calls += 1;
                    return {
                        dev: real.dev,
                        ino: real.ino,
                        size: real.size,
                        // Keep the length stable so only the metadata check catches it.
                        mtimeNs: real.mtimeNs + (calls === 2 ? 1n : 0n),
                        ctimeNs: real.ctimeNs,
                        mode: real.mode,
                    };
                };
                expect(() => readPayload(payload, stat)).toThrow(/changed while/);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });
    });

    await describe('the WebUSB RCM connection', async () => {
        await it('opens and claims interface 0, and releases it', async () => {
            const fake = new FakeUsb();
            const connection = new WebUsbRcm(asDevice(fake));
            await connection.open();
            await connection.close();
            expect(fake.calls).toStrictEqual(['open', 'claim 0', 'release 0', 'close']);
        });

        await it('reads the 16-byte device id and refuses a short one', async () => {
            const fake = new FakeUsb();
            const connection = new WebUsbRcm(asDevice(fake));
            await connection.open();
            expect((await connection.readDeviceId()).length).toBe(16);
            fake.received = new Uint8Array(8);
            await expect(connection.readDeviceId()).rejects.toThrow(/short device ID/);
            expect(fake.transfers[0]).toMatchObject({ endpoint: 1, length: 16 });
        });

        await it('rejects a short write before the trigger', async () => {
            const fake = new FakeUsb();
            fake.written = 4095;
            const connection = new WebUsbRcm(asDevice(fake));
            await connection.open();
            await expect(connection.writeChunk(new Uint8Array(SEND_CHUNK_SIZE))).rejects.toThrow(
                /short RCM write/,
            );
        });

        await it('sends the bootROM stack-copy setup packet and reports the URB status', async () => {
            const fake = new FakeUsb();
            const connection = new WebUsbRcm(asDevice(fake));
            await connection.open();
            expect(await connection.trigger(STACK_COPY_LENGTH)).toBe(-19);
            expect(fake.control).toStrictEqual([
                {
                    requestType: 'standard',
                    recipient: 'endpoint',
                    request: 0,
                    value: 0,
                    index: 0,
                    timeout: 1000,
                    length: 0x7000,
                },
            ]);
            let caught: unknown;
            try {
                await connection.trigger(STACK_COPY_LENGTH + 1);
            } catch (error) {
                caught = error;
            }
            expect(caught instanceof Error ? caught.name : undefined).toBe('UsageError');
        });

        await it('refuses a timeout outside the USB range', () => {
            throwsNamed(() => new WebUsbRcm(asDevice(new FakeUsb()), 99), 'UsageError');
            throwsNamed(() => new WebUsbRcm(asDevice(new FakeUsb()), 10_001), 'UsageError');
        });
    });

    await describe('RCM injection', async () => {
        await it('takes a lease and reselects the same port', async () => {
            await inDirectory(async (directory) => {
                const fixture = new UsbFixture(directory);
                const device = fixture.device('1-2', { controller: 'xhci_hcd' });
                const payload = join(directory, 'payload.bin');
                writeFileSync(payload, 'payload');
                const connection = new FakeConnection();
                const factory = vi.fn(async () => connection);
                const discover = vi.fn(() => [device]);
                const result = await runInjection(payload, {
                    purpose: 'unit test',
                    connectionFactory: factory,
                    discover,
                });
                expect(discover.mock.calls.length).toBe(2);
                expect(factory.mock.calls[0]?.[0]).toBe(device);
                expect(factory.mock.calls[0]?.[1]).toBe(USB_TIMEOUT_MS);
                expect(result.trigger_accepted).toBe(true);
                expect(result.urb_status).toBe(-19);
                expect((result.target as Record<string, unknown>).device_id).toBe('switch-1-2');
                expect(leaseHolder('switch-1-2')).toBe(null);
                expect(connection.triggerLength).toBe(STACK_COPY_LENGTH);
                expect(connection.closed).toBe(true);
            });
        });

        await it('records the wait metadata of a waiting injection', async () => {
            await inDirectory(async (directory) => {
                const fixture = new UsbFixture(directory);
                const device = fixture.device('1-2', { controller: 'xhci_hcd' });
                const payload = join(directory, 'payload.bin');
                writeFileSync(payload, 'payload');
                const factory = vi.fn(async () => new FakeConnection());
                let calls = 0;
                const result = await runInjection(payload, {
                    waitTimeout: 2,
                    expectedSha256: sha256Hex(new TextEncoder().encode('payload')),
                    connectionFactory: factory,
                    discover: () => (++calls === 1 ? [] : [device]),
                    clock: () => 0,
                    sleep: () => undefined,
                });
                expect((result.wait as Record<string, unknown>).attempts).toBe(2);
                expect((result.wait as Record<string, unknown>).elapsed_seconds).toBe(0);
                expect(result.expected_sha256).toBe(sha256Hex(new TextEncoder().encode('payload')));
                expect(factory.mock.calls.length).toBe(1);
            });
        });

        await it('pins the file and sends the configured image', async () => {
            await inDirectory(async (directory) => {
                const fixture = new UsbFixture(directory);
                const device = fixture.device('1-2', { controller: 'xhci_hcd' });
                const payload = join(directory, 'hekate.bin');
                const original = fakeHekate();
                writeFileSync(payload, original);
                const pinned = sha256Hex(original);
                const connection = new FakeConnection();
                const result = await runInjection(payload, {
                    expectedSha256: pinned,
                    connectionFactory: async () => connection,
                    discover: () => [device],
                    hekateEntryId: 'VIBENXK',
                });
                const envelope = new Uint8Array(
                    connection.chunks.reduce((sum, chunk) => sum + chunk.length, 0),
                );
                let offset = 0;
                for (const chunk of connection.chunks) {
                    envelope.set(chunk, offset);
                    offset += chunk.length;
                }
                const at = PAYLOAD_OFFSET + HEKATE_BOOT_CFG_OFFSET;
                expect(new TextDecoder().decode(envelope.slice(at + 4, at + 11))).toBe('VIBENXK');
                expect(result.payload_sha256).toBe(pinned);
                expect(result.hekate_boot).toStrictEqual({ entry_id: 'VIBENXK' });
            });
        });

        await it('aborts on a hash mismatch before waiting or opening USB', async () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-switch-hash-'));
            try {
                const payload = join(root, 'payload.bin');
                writeFileSync(payload, 'payload');
                const factory = vi.fn();
                const discover = vi.fn(() => []);
                await expect(
                    runInjection(payload, {
                        waitTimeout: 2,
                        expectedSha256: '0'.repeat(64),
                        connectionFactory: factory,
                        discover,
                    }),
                ).rejects.toThrow(/SHA-256 mismatch/);
                expect(discover.mock.calls.length).toBe(0);
                expect(factory.mock.calls.length).toBe(0);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it('aborts ambiguous targets before opening USB or taking a lease', async () => {
            await inDirectory(async (directory) => {
                const fixture = new UsbFixture(directory);
                fixture.device('1-2', { address: 3 });
                fixture.device('2-2', { bus: 2, address: 4, charDevice: [189, 260] });
                const payload = join(directory, 'payload.bin');
                writeFileSync(payload, 'payload');
                const factory = vi.fn();
                await expect(
                    runInjection(payload, {
                        connectionFactory: factory,
                        discover: () => discoverRcmDevices(fixture.inventory),
                    }),
                ).rejects.toThrow(/multiple RCM devices/);
                expect(factory.mock.calls.length).toBe(0);
                expect(leaseHolder('switch-1-2')).toBe(null);
                expect(leaseHolder('switch-2-2')).toBe(null);
            });
        });

        await it('aborts a replug to another port instead of following the device', async () => {
            await inDirectory(async (directory) => {
                const fixture = new UsbFixture(directory);
                const device = fixture.device('1-2', { controller: 'xhci_hcd' });
                const payload = join(directory, 'payload.bin');
                writeFileSync(payload, 'payload');
                const factory = vi.fn();
                let calls = 0;
                await expect(
                    runInjection(payload, {
                        connectionFactory: factory,
                        discover: () => (++calls === 1 ? [device] : []),
                    }),
                ).rejects.toThrow(/no RCM device matches/);
                expect(factory.mock.calls.length).toBe(0);
                expect(leaseHolder('switch-1-2')).toBe(null);
            });
        });
    });
};
