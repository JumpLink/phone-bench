import { describe, expect, it } from '@gjsify/unit';

import {
    BINARY_FACTS,
    TEXT_FACTS,
    cleanFact,
    describeHardware,
    describeSystem,
    enabledNodes,
    hardwareText,
    imageKind,
    maskBytes,
    parseDeviceTree,
    texts,
    uniqueKind,
} from './index.js';
import type { PhoneCapture } from './index.js';

interface Node {
    readonly name: string;
    readonly properties?: Readonly<Record<string, string>>;
    readonly children?: readonly Node[];
}

/** Writes a device tree as the specification says. */
function flatten(root: Node): Uint8Array {
    const encoder = new TextEncoder();
    const body: number[] = [];
    const names: number[] = [];
    const word = (value: number): void =>
        void body.push(value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255);
    const padded = (bytes: Uint8Array): void => {
        body.push(...bytes);
        while (body.length % 4 !== 0) body.push(0);
    };
    const write = ({ name, properties = {}, children = [] }: Node): void => {
        word(1);
        padded(encoder.encode(`${name}\0`));
        for (const [key, value] of Object.entries(properties)) {
            const bytes = encoder.encode(`${value}\0`);
            word(3);
            word(bytes.length);
            word(names.length);
            names.push(...encoder.encode(`${key}\0`));
            padded(bytes);
        }
        word(4);
        children.forEach(write);
        word(2);
    };
    write(root);
    word(9);
    const made = new Uint8Array(40 + body.length + names.length);
    const view = new DataView(made.buffer);
    view.setUint32(0, 0xd00dfeed);
    view.setUint32(4, made.length);
    view.setUint32(8, 40);
    view.setUint32(12, 40 + body.length);
    made.set(body, 40);
    made.set(names, 40 + body.length);
    return made;
}

const TREE = flatten({
    name: '',
    properties: { model: 'Fake Phone', compatible: 'maker,phone\0maker,chip' },
    children: [
        { name: 'chosen', properties: { bootargs: 'a.serialno=ABCD1234 quiet a.cpuid=0x77' } },
        {
            name: 'i2c@1',
            properties: { compatible: 'maker,i2c', status: 'okay' },
            children: [{ name: 'touch@38', properties: { compatible: 'focaltech,ft5406' } }],
        },
        {
            name: 'i2c@2',
            properties: { compatible: 'maker,i2c', status: 'disabled' },
            children: [{ name: 'nfc@28', properties: { compatible: 'nxp,nfc' } }],
        },
    ],
});

const FACTS = new Map([
    [
        'properties.txt',
        '[ro.board.platform]: [kona]\n[ro.build.version.release]: [17]\n[ro.lineage.version]: [24.0-x]\n[ro.vendor.build.fingerprint]: [Maker/phone:12]\n',
    ],
    ['kernel.txt', 'Linux version 4.19.325-perf (build@host) #1\nmsm_drm.dsi_display0=qcom,panel_x: b=1'],
    [
        'chips.txt',
        '/sys/bus/i2c/devices/1-0040|cs35l41|cs35l41-i2c|cirrus,cs35l41 \n/sys/bus/i2c/devices/4-003b|p9415||idt,p9415 \n/sys/bus/i2c/devices/i2c-1|Geni-I2C|| ',
    ],
    ['input.txt', 'I: Bus=0000\nN: Name="gpio-keys"\n'],
    [
        'sensors.txt',
        'Sensor List:\n0x00000001) pedometer  Wakeup         | qualcomm | ver: 1 |\n0x00000002) pedometer  Non-wakeup | qualcomm | ver: 1 |\n0x00000005) stationary_detect_wakeup  | qualcomm | ver: 1 |\n0x25) active-count = 1; x\n',
    ],
    ['sound.txt', ' 0 [snd ]: snd-card - snd-card\n        snd-card\n00-00: x'],
    ['cameras.txt', 'Number of camera devices: 5\n'],
]);

export default async () => {
    await describe('what a capture takes', async () => {
        await it('knows the images, and only those of the slot in use', async () => {
            expect(
                ['boot', 'dtbo_a', 'vbmeta_system', 'vendor_boot_b'].map((name) => imageKind(name)),
            ).toStrictEqual(['start', 'start', 'start', 'start']);
            expect([imageKind('vendor'), imageKind('odm_a', 'a'), imageKind('odm_b', 'a')]).toStrictEqual([
                'drivers',
                'drivers',
                undefined,
            ]);
            expect(
                ['modem', 'NON-HLOS', 'xbl_config_4', 'md1img', 'tzsw'].every(
                    (name) => imageKind(name) === 'firmware',
                ),
            ).toBe(true);
        });

        await it('leaves the data, keys and memory dumps of the person alone', async () => {
            const private_ =
                'userdata metadata cache misc frp keystore sec rawdump logdump minidump super system persist modemst1 efs nvram storsec ssd';
            for (const name of private_.split(' ')) {
                expect(imageKind(name)).toBe(undefined);
            }
            // What one phone only has is the matter of the backup, with its own rules.
            for (const name of ['boot', 'modem', 'dsp', 'vendor', 'radio'])
                expect(uniqueKind(name)).toBe(undefined);
        });

        await it('asks only questions that fit into the quotes of su, and no two into one file', async () => {
            const facts = [...BINARY_FACTS, ...TEXT_FACTS];
            expect(facts.filter(({ command }) => command.includes("'"))).toStrictEqual([]);
            expect(new Set(facts.map(({ file }) => file)).size).toBe(facts.length);
        });

        await it('takes out what names one phone', async () => {
            const text = cleanFact(
                'androidboot.serialno=ABCD1234 androidboot.cpuid=0x77 dtb_idx=0 ABCD1234',
                ['ABCD1234'],
            );
            expect(text).toBe(
                'androidboot.serialno=<removed> androidboot.cpuid=<removed> dtb_idx=0 <removed>',
            );
            const masked = maskBytes(TREE, ['ABCD1234']);
            expect(masked.length).toBe(TREE.length);
            const [chosen] = parseDeviceTree(masked).children;
            expect(chosen && texts(chosen, 'bootargs')).toStrictEqual([
                'a.serialno=xxxxxxxx quiet a.cpuid=xxxx',
            ]);
        });
    });

    await describe('a device tree', async () => {
        await it('is read with its names, paths and lists', async () => {
            const tree = parseDeviceTree(TREE);
            expect(texts(tree, 'compatible')).toStrictEqual(['maker,phone', 'maker,chip']);
            expect(enabledNodes(tree).map(({ path }) => path)).toStrictEqual([
                '/',
                '/chosen',
                '/i2c@1',
                '/i2c@1/touch@38',
            ]);
        });

        await it('that is cut or something else is refused', async () => {
            const refused = (bytes: Uint8Array): boolean => {
                try {
                    parseDeviceTree(bytes);
                    return false;
                } catch {
                    return true;
                }
            };
            expect(refused(new TextEncoder().encode('no such file'))).toBe(true);
            for (const length of [0, 3, 8, 39, 41, 60, 100, 200]) {
                expect(refused(TREE.slice(0, length))).toBe(true);
            }
            const long = TREE.slice();
            // The length of the first property.
            new DataView(long.buffer).setUint32(52, 0xfffffff0);
            expect(refused(long)).toBe(true);
        });
    });

    await describe('the page about the hardware', async () => {
        const hardware = describeHardware(FACTS, parseDeviceTree(TREE));

        await it('names the chips, and which of them have a driver', async () => {
            expect(hardware.chips.map(({ address, driver }) => [address, driver])).toStrictEqual([
                ['1-0040', 'cs35l41-i2c'],
                ['4-003b', undefined],
            ]);
            expect(hardware.sensors).toStrictEqual(['pedometer', 'stationary_detect_wakeup']);
            expect([hardware.panel, hardware.cameras, hardware.kernel, hardware.nodes]).toStrictEqual([
                'qcom,panel_x',
                5,
                '4.19.325-perf',
                4,
            ]);
            expect(hardware.sound).toStrictEqual(['snd-card - snd-card']);
        });

        await it('says which system ran, not which one it pretends to be', async () => {
            expect(describeSystem(FACTS)).toStrictEqual({
                system: 'LineageOS 24.0-x, Android 17',
                drivers: 'Maker/phone:12',
            });
        });

        await it('is there also when the phone gave almost nothing', async () => {
            const capture: PhoneCapture = {
                codename: 'fajita',
                ...describeSystem(new Map()),
                createdAt: '2026-12-25T10:00:00.000Z',
                root: false,
                images: [],
                facts: [],
                missing: [],
            };
            const empty = hardwareText(capture, describeHardware(new Map()));
            expect(empty).toContain('Read by Phone Bench on 2026-12-25, without root.');
            expect(empty.includes('## Chips')).toBe(false);
            expect(hardwareText(capture, hardware)).toContain(
                '| i2c 1-0040 | cs35l41 | cs35l41-i2c | cirrus,cs35l41 |',
            );
        });
    });
};
