// The hardware-free tests of the Switch protocol code.
//
// The cases come from the Python prototype's test_phone_bench.py (RCM),
// test_switch_sd.py (layout) and test_switch_remote.py (input builders),
// kept in the same order where the subject is the same. The fixed byte
// values are the protocol's: if one differs, the console silently ignores
// the payload.

import { describe, expect, it } from '@gjsify/unit';

import { sha256Hex } from './apple-dfu.js';
import { BenchError } from './errors.js';
import {
    HEKATE_BOOT_CFG_OFFSET,
    HEKATE_BOOT_CFG_SIZE,
    INTERMEZZO,
    INTERMEZZO_LOCATION,
    INTERMEZZO_SHA256,
    MAX_ENVELOPE_BYTES,
    MAX_PAYLOAD_BYTES,
    PAYLOAD_OFFSET,
    RCM_HEADER_SIZE,
    RCM_MAX_TRANSFER,
    RCM_PAYLOAD_ADDR,
    SEND_CHUNK_SIZE,
    applyHekateBootConfig,
    buildEnvelope,
    hekateBootConfig,
    normalizeExpectedSha256,
    requirePayloadSha256,
    selectDevice,
    transferChunkCount,
    uploadEnvelope,
    waitForRcmDevice,
} from './switch/rcm.js';
import type { RcmConnection, RcmTarget } from './switch/rcm.js';
import { AU_SECTORS, hekateLayout } from './switch/sd.js';
import {
    ALLOWED_COMMANDS,
    MAX_HOLD_MS,
    MAX_TOUCH_POINTS,
    MAX_WAIT_MS,
    clickSteps,
    decodeScreen,
    holdLine,
    inputSteps,
    jpegSize,
    sequenceSteps,
    touchLine,
    validateHost,
} from './switch/remote.js';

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

/** One RCM console, as the pure side sees it. */
function target(name: string, options: Partial<RcmTarget> = {}): RcmTarget {
    return {
        sysfsName: name,
        portPath: options.portPath ?? name.split('-')[1] ?? '1',
        bus: options.bus ?? 1,
        address: options.address ?? 3,
        vendor: 0x0955,
        product: 0x7321,
        controller: options.controller ?? null,
    };
}

/** A connection that keeps every chunk it is given. */
class FakeConnection implements RcmConnection {
    readonly chunks: Uint8Array[] = [];
    triggerLength: number | undefined;

    async readDeviceId(): Promise<Uint8Array> {
        return Uint8Array.from({ length: 16 }, (_, index) => index);
    }

    async writeChunk(data: Uint8Array): Promise<void> {
        if (data.length !== SEND_CHUNK_SIZE) throw new BenchError('test connection requires full chunks');
        this.chunks.push(data);
    }

    async trigger(length: number): Promise<number> {
        this.triggerLength = length;
        return -19;
    }
}

/** hekate's version block behind the boot config, as a payload has it. */
function fakeHekate(): Uint8Array {
    const payload = new Uint8Array(HEKATE_BOOT_CFG_OFFSET + HEKATE_BOOT_CFG_SIZE + 4 + 64);
    payload.fill(0x11, 0, HEKATE_BOOT_CFG_OFFSET);
    payload.set(new TextEncoder().encode('ICTC6551'), HEKATE_BOOT_CFG_OFFSET + HEKATE_BOOT_CFG_SIZE);
    payload.fill(0x22, HEKATE_BOOT_CFG_OFFSET + HEKATE_BOOT_CFG_SIZE + 8);
    return payload;
}

export default async () => {
    await describe('the RCM envelope', async () => {
        await it('matches the layout of the RCM protocol', () => {
            const payload = Uint8Array.from([
                ...new TextEncoder().encode('PAYLOAD'),
                ...Array.from({ length: 32 }, (_, i) => i),
            ]);
            const envelope = buildEnvelope(payload);
            const view = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength);
            expect(view.getUint32(0, true)).toBe(RCM_MAX_TRANSFER);
            expect(envelope.slice(4, RCM_HEADER_SIZE)).toStrictEqual(new Uint8Array(RCM_HEADER_SIZE - 4));
            const stackOffset = RCM_HEADER_SIZE;
            expect(view.getUint32(stackOffset, true)).toBe(INTERMEZZO_LOCATION);
            const intermezzoOffset = stackOffset + INTERMEZZO_LOCATION - RCM_PAYLOAD_ADDR;
            expect(envelope.slice(intermezzoOffset, intermezzoOffset + 92)).toStrictEqual(INTERMEZZO);
            expect(PAYLOAD_OFFSET).toBe(0x102a8);
            expect(envelope.slice(PAYLOAD_OFFSET, PAYLOAD_OFFSET + payload.length)).toStrictEqual(payload);
            expect(envelope.length % SEND_CHUNK_SIZE).toBe(0);
            expect(sha256Hex(INTERMEZZO)).toBe(INTERMEZZO_SHA256);
        });

        await it('has an exact payload limit', () => {
            expect(MAX_PAYLOAD_BYTES).toBe(0x1fd58);
            const envelope = buildEnvelope(new Uint8Array(MAX_PAYLOAD_BYTES).fill(0x78));
            expect(envelope.length).toBe(MAX_ENVELOPE_BYTES);
            expect(envelope.length).toBe(192 * 1024);
            expect(transferChunkCount(envelope)).toBe(49);
            throwsNamed(() => buildEnvelope(new Uint8Array(MAX_PAYLOAD_BYTES + 1)), 'UsageError');
            throwsNamed(() => buildEnvelope(new Uint8Array()), 'UsageError');
        });

        await it('uploads odd and even chunk counts, switching buffers only when even', async () => {
            const odd = buildEnvelope(Uint8Array.from([0x78]));
            const oddConnection = new FakeConnection();
            expect(await uploadEnvelope(oddConnection, odd)).toBe(odd.length);
            expect(oddConnection.chunks.length).toBe(odd.length / SEND_CHUNK_SIZE);
            const joined = new Uint8Array(oddConnection.chunks.reduce((sum, chunk) => sum + chunk.length, 0));
            let offset = 0;
            for (const chunk of oddConnection.chunks) {
                joined.set(chunk, offset);
                offset += chunk.length;
            }
            expect(joined).toStrictEqual(odd);

            const even = buildEnvelope(new Uint8Array(SEND_CHUNK_SIZE).fill(0x78));
            const evenConnection = new FakeConnection();
            const written = await uploadEnvelope(evenConnection, even);
            expect(written).toBe(even.length + SEND_CHUNK_SIZE);
            expect(evenConnection.chunks.at(-1)).toStrictEqual(new Uint8Array(SEND_CHUNK_SIZE));
        });

        await it('refuses an unaligned internal envelope', async () => {
            let refused = false;
            try {
                await uploadEnvelope(new FakeConnection(), new Uint8Array([1, 2, 3]));
            } catch (error) {
                refused = error instanceof BenchError;
            }
            expect(refused).toBe(true);
        });

        await it('normalizes and enforces the expected payload hash', () => {
            const payload = new TextEncoder().encode('payload');
            const expected = sha256Hex(payload).toUpperCase();
            const normalized = normalizeExpectedSha256(expected);
            expect(normalized).toBe(expected.toLowerCase());
            requirePayloadSha256(payload, normalized);
            expect(() => requirePayloadSha256(payload, '0'.repeat(64))).toThrow(/SHA-256 mismatch/);
            throwsNamed(() => normalizeExpectedSha256('not-a-hash'), 'UsageError');
        });
    });

    await describe('the RCM target', async () => {
        await it('refuses several devices unless one is named exactly', () => {
            const first = target('1-2', { address: 3 });
            const second = target('2-2', { bus: 2, address: 4 });
            const devices = [first, second];
            expect(() => selectDevice(devices)).toThrow(/multiple RCM devices/);
            expect(selectDevice(devices, { deviceId: 'switch-2-2' })).toBe(second);
            expect(selectDevice(devices, { port: '1-2' })).toBe(first);
        });

        await it('rejects unknown and missing devices', () => {
            expect(() => selectDevice([])).toThrow(/no Nintendo Switch/);
            expect(() => selectDevice([], { deviceId: 'switch-1-2' })).toThrow(/no RCM device matches/);
        });

        await it('keeps dots as underscores in the identity', () => {
            const device = target('1-2.3', { portPath: '2.3' });
            expect(selectDevice([device]).sysfsName).toBe('1-2.3');
        });

        await it('rejects an unknown controller', () => {
            expect(() =>
                waitForRcmDevice({ discover: () => [target('1-2')], clock: () => 0, sleep: () => {} }),
            ).toThrow(/xHCI or dwc_otg/);
        });

        await it('returns the first unambiguous device', () => {
            const device = target('1-2', { controller: 'xhci_hcd' });
            let now = 0;
            let calls = 0;
            const { device: selected, record } = waitForRcmDevice({
                timeoutSeconds: 2,
                discover: () => (++calls === 1 ? [] : [device]),
                clock: () => now,
                sleep: (seconds) => {
                    now += seconds;
                },
            });
            expect(selected).toBe(device);
            expect(record.attempts).toBe(2);
            expect(record.elapsed_seconds).toBe(0.25);
        });

        await it('ignores nonmatching devices when a target is selected', () => {
            const other = target('1-2');
            const wanted = target('2-2', { bus: 2, address: 4, controller: 'xhci_hcd' });
            let now = 0;
            let calls = 0;
            const { device: selected, record } = waitForRcmDevice({
                deviceId: 'switch-2-2',
                timeoutSeconds: 2,
                discover: () => (++calls === 1 ? [other] : [other, wanted]),
                clock: () => now,
                sleep: (seconds) => {
                    now += seconds;
                },
            });
            expect(selected).toBe(wanted);
            expect(record.attempts).toBe(2);
        });

        await it('times out without opening USB', () => {
            let now = 0;
            expect(() =>
                waitForRcmDevice({
                    timeoutSeconds: 1,
                    discover: () => [],
                    clock: () => now,
                    sleep: (seconds) => {
                        now += seconds;
                    },
                }),
            ).toThrow(/within 1 seconds/);
            expect(now).toBe(1);
        });

        await it('refuses multiple unselected devices', () => {
            expect(() =>
                waitForRcmDevice({ discover: () => [target('1-2'), target('2-2', { bus: 2, address: 4 })] }),
            ).toThrow(/multiple RCM devices/);
        });

        await it('rejects an out-of-range timeout before discovering', () => {
            let discovered = false;
            for (const timeoutSeconds of [0, 3601]) {
                throwsNamed(
                    () => waitForRcmDevice({ timeoutSeconds, discover: () => ((discovered = true), []) }),
                    'UsageError',
                );
            }
            expect(discovered).toBe(false);
        });
    });

    await describe('the hekate boot config', async () => {
        await it('sets autoboot from the entry id, as r2p does', () => {
            const config = hekateBootConfig('VIBENXK');
            expect(config.length).toBe(HEKATE_BOOT_CFG_SIZE);
            expect(config[0]).toBe(0x05);
            expect(config.slice(1, 4)).toStrictEqual(new Uint8Array(3));
            expect(new TextDecoder().decode(config.slice(4, 11))).toBe('VIBENXK');
            expect(config[11]).toBe(0);
            expect(config.slice(12).some((byte) => byte !== 0)).toBe(false);
        });

        await it('opens the SD card only for UMS', () => {
            const config = hekateBootConfig(undefined, 'sd');
            expect(config[0]).toBe(0x01);
            expect(config[3]).toBe(0x20);
            expect(config[4]).toBe(0);
            expect(() => hekateBootConfig(undefined, 'emmc-gpp')).toThrow(/unsupported hekate UMS/);
        });

        await it("keeps the entry id within hekate's seven characters", () => {
            for (const bad of ['', 'VIBENXKX', 'a b', 'Ä']) {
                throwsNamed(() => hekateBootConfig(bad), 'UsageError');
            }
            throwsNamed(() => hekateBootConfig(), 'UsageError');
            throwsNamed(() => hekateBootConfig('A', 'sd'), 'UsageError');
        });

        await it('writes only the config block', () => {
            const payload = fakeHekate();
            const config = hekateBootConfig('VIBENXK');
            const patched = applyHekateBootConfig(payload, config);
            const end = HEKATE_BOOT_CFG_OFFSET + HEKATE_BOOT_CFG_SIZE;
            expect(patched.length).toBe(payload.length);
            expect(patched.slice(0, HEKATE_BOOT_CFG_OFFSET)).toStrictEqual(
                payload.slice(0, HEKATE_BOOT_CFG_OFFSET),
            );
            expect(patched.slice(HEKATE_BOOT_CFG_OFFSET, end)).toStrictEqual(config);
            expect(patched.slice(end)).toStrictEqual(payload.slice(end));
            expect(payload.slice(HEKATE_BOOT_CFG_OFFSET, end).some((byte) => byte !== 0)).toBe(false);
        });

        await it('refuses a non-hekate or preconfigured payload', () => {
            const config = hekateBootConfig(undefined, 'sd');
            expect(() => applyHekateBootConfig(new Uint8Array(0x200), config)).toThrow(/not a hekate image/);
            const configured = applyHekateBootConfig(fakeHekate(), config);
            expect(() => applyHekateBootConfig(configured, config)).toThrow(/already carries/);
        });
    });

    await describe('the SD card layout', async () => {
        // The 512 GB card hekate partitioned with 64 GiB Linux on 2026-12-02.
        const cardSectors = 999743488;
        await it('matches what hekate wrote on the card', () => {
            const layout = hekateLayout(cardSectors, 64 * 1024);
            expect([layout.fat_start, layout.fat_sectors]).toStrictEqual([32768, 865468416]);
            expect([layout.linux_start, layout.linux_sectors]).toStrictEqual([865501184, 134217728]);
            expect((layout.linux_start + layout.linux_sectors) % AU_SECTORS).toBe(0);
        });

        await it('lets FAT take the card without Linux', () => {
            const layout = hekateLayout(cardSectors, 0);
            expect(layout.linux_sectors).toBe(0);
            expect(layout.fat_start + layout.fat_sectors).toBe(32768 + 865468416 + 134217728);
        });

        await it('rejects what hekate rejects', () => {
            expect(() => hekateLayout(cardSectors, 4096)).toThrow();
            expect(() => hekateLayout((16 * 2 ** 30) / 512, 16 * 1024)).toThrow();
        });
    });

    await describe('the Switch input builders', async () => {
        await it('sends one command per button with host waits', () => {
            expect(clickSteps(['ddown', 'DU', 'dleft', 'DRIGHT', 'a'], 200)).toStrictEqual([
                'click DDOWN',
                200,
                'click DUP',
                200,
                'click DLEFT',
                200,
                'click DRIGHT',
                200,
                'click A',
            ]);
            expect(clickSteps(['X', 'B'])).toStrictEqual(['click X', 'click B']);
        });

        await it('builds a sequence of presses, waits, clicks and sticks', () => {
            expect(
                sequenceSteps([
                    { press: 'ZL' },
                    { wait_ms: 100 },
                    { button: 'DD' },
                    { release: 'zl' },
                    { stick: 'left', x: -32768, y: 32767 },
                    { stick: 'RIGHT', x: 0, y: 0 },
                ]),
            ).toStrictEqual([
                'press ZL',
                100,
                'click DDOWN',
                'release ZL',
                'setStick LEFT -32768 32767',
                'setStick RIGHT 0 0',
            ]);
        });

        await it('never builds clickSeq', () => {
            expect(ALLOWED_COMMANDS.has('clickSeq')).toBe(false);
        });

        await it('builds touch, hold and detach', () => {
            expect(
                touchLine([
                    [0, 0],
                    [1280, 720],
                ]),
            ).toBe('touch 0 0 1280 720');
            expect(holdLine(10, 20, 15)).toBe('touchHold 10 20 15');
            expect(inputSteps({ detach: true })).toStrictEqual(['detachController']);
        });

        await it('checks ranges and names', () => {
            const bad = [
                () => clickSteps(['peek']),
                () => clickSteps(['A\r\npoke']),
                () => clickSteps([]),
                () => clickSteps(['A'], -1),
                () => clickSteps(['A'], MAX_WAIT_MS + 1),
                () => clickSteps(['A', 'B', 'X'], MAX_WAIT_MS / 2 + 1),
                () => sequenceSteps([{ button: 'A', press: 'B' }]),
                () => sequenceSteps([{ stick: 'UP', x: 0, y: 0 }]),
                () => sequenceSteps([{ stick: 'LEFT', x: 0x8000, y: 0 }]),
                () => sequenceSteps([{ stick: 'LEFT', x: -0x8001, y: 0 }]),
                () => sequenceSteps(['A']),
                () => sequenceSteps([{ wait_ms: true }]),
                () => touchLine([[1281, 0]]),
                () => touchLine([[0, 721]]),
                () => touchLine([[-1, 0]]),
                () => touchLine([[1, 2, 3]]),
                () => touchLine(Array.from({ length: MAX_TOUCH_POINTS + 1 }, () => [0, 0])),
                () => holdLine(1, 1, 14),
                () => holdLine(1, 1, MAX_HOLD_MS + 1),
                () => holdLine('1', 1, 100),
                () => inputSteps({}),
                () => inputSteps({ click: ['A'], touch: [[1, 1]] }),
                () => inputSteps({ sequence: [{ button: 'A' }], wait_ms: 5 }),
                () => inputSteps({ hold: { x: 1, y: 1 } }),
                () => inputSteps({ detach: 'yes' }),
            ];
            for (const build of bad) throwsNamed(build, 'SwitchRemoteError');
        });

        await it('validates the host as an address or a name', () => {
            expect(validateHost(' 192.0.2.7 ')).toBe('192.0.2.7');
            expect(validateHost('2001:db8::1')).toBe('2001:db8::1');
            expect(validateHost('switch.local')).toBe('switch.local');
            for (const bad of [
                '',
                '999.1.1.1',
                'a b',
                'host;peek',
                '-x.local',
                'a..b',
                'x'.repeat(300),
                'host\r\nx',
            ]) {
                throwsNamed(() => validateHost(bad), 'SwitchRemoteError');
            }
        });
    });

    await describe('the screen JPEG', async () => {
        // Start of image, a frame header for 1280x720 with one component, end of image.
        const jpeg = Uint8Array.from([
            0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0xd0, 0x05, 0x00, 0x01, 0x01, 0x11, 0x00, 0xff,
            0xd9,
        ]);
        await it('drops bytes after the end of image', () => {
            const hex = [...jpeg, 0x00, 0x00]
                .map((byte) => byte.toString(16).padStart(2, '0'))
                .join('')
                .toUpperCase();
            expect(decodeScreen(hex)).toStrictEqual(jpeg);
        });

        await it('reads width and height from the frame header', () => {
            expect(jpegSize(jpeg)).toStrictEqual([1280, 720]);
        });

        await it('is a clear error when the capture failed', () => {
            for (const answer of ['', 'ZZ', '00112233', 'FFD8FFC0', 'capssc, 1204: 0x668ce']) {
                expect(() => decodeScreen(answer)).toThrow(/screen capture failed on the console/);
            }
        });
    });
};
