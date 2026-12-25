import { describe, expect, it } from '@gjsify/unit';

import {
    BINARY_FACTS,
    TEXT_FACTS,
    cleanFact,
    describeHardware,
    describeSystem,
    enabledNodes,
    findMainline,
    findProcessor,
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
                'kernel.txt',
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

    await describe('a fact', async () => {
        await it('keeps the options of the kernel, which only sound like a serial number', async () => {
            const options = 'CONFIG_USB_SERIAL=m\nCONFIG_GNSS_SERIAL=y';
            expect(cleanFact('kernel-config.txt', `${options}\nserial=77`, [])).toBe(
                `${options}\nserial=<removed>`,
            );
        });

        await it('names no chip number and no radio in the way of getprop', async () => {
            const text = [
                '[ro.boot.cpuid]: [0xc0ffee]',
                '[ro.boot.cert]: [M1234]',
                '[persist.vendor.sys.fp.uid]: [0039ab]',
                '[persist.vendor.wifimac]: [aabbccddeeff]',
                '[ro.boot.hwc]: [GLOBAL]',
                '[ro.build.uuid]: [IMI]',
            ].join('\n');
            expect(cleanFact('properties.txt', text, []).split('\n')).toStrictEqual([
                '[ro.boot.cpuid]: [<removed>]',
                '[ro.boot.cert]: [<removed>]',
                '[persist.vendor.sys.fp.uid]: [<removed>]',
                '[persist.vendor.wifimac]: [<removed>]',
                '[ro.boot.hwc]: [GLOBAL]',
                '[ro.build.uuid]: [IMI]',
            ]);
        });

        await it('is clean in no time, whatever the phone sends', async () => {
            const start = Date.now();
            for (const word of [
                'a.',
                'a',
                ' ',
                'input: ',
                ' HID v1 [',
                '[a',
                'uid',
                '| ',
                'a@',
                '0x1) a |',
            ]) {
                const long = word.repeat(Math.floor(1_000_000 / word.length));
                for (const file of ['properties.txt', 'kernel-log.txt', 'input.txt', 'power.txt']) {
                    cleanFact(file, long, ['ABCD1234']);
                    cleanFact(file, `${long} (AVRCP) as x`, []);
                }
                describeHardware(new Map([...FACTS.keys()].map((file) => [file, `0x1) ${long}`])));
                maskBytes(new TextEncoder().encode(long), []);
            }
            expect(Date.now() - start < 20_000).toBe(true);
        });

        await it('leaves out the headset, the keyboard and the mouse of the person', async () => {
            const input = [
                'I: Bus=0019 Vendor=0001\nN: Name="gpio-keys"\nS: Sysfs=/devices/platform/x',
                'I: Bus=0005 Vendor=004c\nN: Name="Kim\'s Keyboard"\nS: Sysfs=/devices/virtual/misc/uhid/0005',
                'I: Bus=0000 Vendor=0000\nN: Name="Kim\'s Buds (AVRCP)"\nS: Sysfs=/devices/virtual/input/input9',
                'I: Bus=0003 Vendor=046d\nN: Name="Kim\'s Mouse"\nS: Sysfs=/devices/platform/usb1',
                'I: Bus=0006 Vendor=0000\nN: Name="uinput-fpc"\nS: Sysfs=/devices/virtual/input/input9',
            ].join('\n\n');
            const clean = cleanFact('input.txt', input, []);
            expect(clean.includes('Kim')).toBe(false);
            expect(clean.match(/Name="[^"]+"/g)).toStrictEqual(['Name="gpio-keys"', 'Name="uinput-fpc"']);
            const power = cleanFact(
                'power.txt',
                '== /a/battery\nPOWER_SUPPLY_NAME=battery\n== /a/hid-kim\nPOWER_SUPPLY_NAME=hid-kim\nPOWER_SUPPLY_SCOPE=Device\n== /a/usb\nPOWER_SUPPLY_NAME=usb',
                [],
            );
            expect([power.includes('kim'), power.match(/NAME=/g)?.length]).toStrictEqual([false, 2]);
            const log = cleanFact(
                'kernel-log.txt',
                "[1] input: Kim's Keyboard as /devices/virtual/misc/uhid/0005:1/input/input10\n[2] hid-generic 0005: input,hidraw0: BLUETOOTH HID v1.00 Keyboard [Kim's Keyboard] on x\n[3] input: Kim's Buds (AVRCP) as /devices/virtual/input/input11\n[4] input: gpio-keys as /devices/platform/y",
                [],
            );
            expect(log.includes('Kim')).toBe(false);
            expect(log).toContain('input: gpio-keys as /devices/platform/y');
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
            // A name without an end is no way to make the read grow.
            const endless = flatten({ name: '', children: [{ name: 'x'.repeat(300) }] });
            expect(refused(endless)).toBe(true);
            const long = TREE.slice();
            // The length of the first property.
            new DataView(long.buffer).setUint32(52, 0xfffffff0);
            expect(refused(long)).toBe(true);
        });
    });

    await describe('the mainline kernel', async () => {
        const known = (...names: string[]): string => {
            const one = findMainline(names);
            return one === undefined ? '-' : `${one.match} ${one.compatible}`;
        };

        await it('knows a chip by its name, or by its part number under another name', async () => {
            expect(known('cirrus,cs35l41')).toBe('same cirrus,cs35l41');
            expect(known('qcom,fsa4480-i2c')).toBe('similar fcs,fsa4480');
            expect(known('ti,bq2597x-standalone')).toBe('similar ti,bq25975');
            expect(known('maker,own-name', 'cirrus,cs35l41')).toBe('same cirrus,cs35l41');
        });

        await it('says nothing of a chip it does not know', async () => {
            for (const name of ['idt,p9415', 'xiaomi,spi-for-tp', 'qcom,i2c-pmic', 'xxxxx', '', ',']) {
                expect(known(name)).toBe('-');
            }
        });

        await it('names the boards with the processor, those of the same maker first', async () => {
            const kona = findProcessor('kona', ['Xiaomi']);
            expect(kona?.name).toBe('sm8250');
            expect(kona?.boards[0]?.startsWith('sm8250-xiaomi-')).toBe(true);
            expect(kona?.boards.includes('sm8250-mtp')).toBe(true);
            expect(findProcessor('sdm845')?.boards.includes('sdm845-oneplus-fajita')).toBe(true);
            expect(findProcessor('nothing')).toBe(undefined);
            expect(findProcessor('')).toBe(undefined);
        });
    });

    await describe('the page about the hardware', async () => {
        const hardware = describeHardware(FACTS, parseDeviceTree(TREE));

        await it('names the chips, and which of them have a driver', async () => {
            expect(hardware.chips.map(({ address, driver }) => [address, driver])).toStrictEqual([
                ['1-0040', 'cs35l41-i2c'],
                ['4-003b', undefined],
            ]);
            expect(hardware.sensors.map(({ name }) => name)).toStrictEqual([
                'pedometer',
                'stationary_detect_wakeup',
            ]);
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
                '| i2c 1-0040 | cs35l41 | cs35l41-i2c | cirrus,cs35l41 | cirrus,cs35l41 (sound/soc/codecs/cs35l41-i2c) |',
            );
        });
    });
};
