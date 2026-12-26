import { describe, expect, it } from '@gjsify/unit';

import {
    LINUX_FACTS,
    LINUX_IDENTITY,
    LINUX_TREE,
    PHONE_MODELS,
    cleanLinuxFact,
    describeLinux,
    describeRelease,
    linuxCodename,
    portState,
    readIdentity,
} from './index.js';
import type { PortItem } from './index.js';

const BASE = '/sys/firmware/devicetree/base';
const IDENTITY = readIdentity(
    [
        'uid=1000',
        'name=kim',
        'name=kim-apollo.fritz.box',
        'name=user',
        'name=Kim Doe,,,',
        'secret=ab12cd34',
        'model=Xiaomi Mi 10T Pro',
        'compatible=xiaomi,apollo qcom,sm8250 ',
        'cmdline=androidboot.serialno=SERIAL99 androidboot.cpuid=0xfeed1234 x.serial=0',
    ].join('\n'),
);

/** Lines of `chips.txt`: `bus|address|name|driver|compatible|node`. */
const chips = (...rows: readonly string[]): string =>
    rows
        .map((row) => {
            const [bus, address, name, driver, compatible, node = ''] = row.split('|');
            return `/sys/bus/${bus}/devices/${address}|${name}|${driver}|${compatible} |${node && BASE + node}`;
        })
        .join('\n');
const nodes = (...rows: readonly string[]): string => rows.map((row) => `${BASE}${row}`).join('\n');

export default async () => {
    await describe('the questions to a phone that runs Linux', async () => {
        await it('hold no single quote, change nothing and go into one file each', async () => {
            const commands = [
                LINUX_IDENTITY,
                LINUX_TREE.command,
                ...LINUX_FACTS.map(({ command }) => command),
            ];
            expect(commands.filter((command) => command.includes("'"))).toStrictEqual([]);
            // The only place anything is written to.
            expect(
                commands.filter((one) => />(?!\s*\/dev\/null|=)/.test(one.replace(/2>\/dev\/null/g, ''))),
            ).toStrictEqual([]);
            const files = LINUX_FACTS.map(({ file }) => file);
            expect(new Set(files).size).toBe(files.length);
            for (const file of ['mounts.txt', 'partitions.txt', 'properties.txt']) {
                expect(files.includes(file)).toBe(false);
            }
        });
    });

    await describe('a fact from Linux', async () => {
        const clean = (file: string, text: string): string => cleanLinuxFact(file, text, IDENTITY);

        await it('names no person, no phone and no computer', async () => {
            expect(IDENTITY.root).toBe(false);
            const text = clean(
                'kernel-log.txt',
                [
                    '[    0.0][    T0] Linux version 7.1.0 (kim@laptop) (gcc 15) #1',
                    '[    1.0] host kim-apollo.fritz.box and KIM, not kimono; user space of xiaomi,apollo',
                    '[    2.0] SERIAL99 feed1234 ab12cd34 at 192.168.0.4, fe80::1:2, aa:bb:cc:dd:ee:ff',
                    '[    3.0] root 01234567-89ab-cdef-0123-456789abcdef mounted',
                    '[    4.0] usb 1-1: Product: Doe Stick',
                    "[    5.0] input: Ann's Mouse as /devices/platform/a6.usb/usb1/1-1/input/input9",
                    '[    6.0] systemd[1]: Started something private',
                    '[    7.0] audit: type=1100 acct="ann"',
                    '[    8.0] input: gpio-keys as /devices/platform/gpio-keys/input/input0',
                    '[    9.0] arm-smmu 15000000.iommu: probing',
                ].join('\n'),
            );
            for (const own of [
                'laptop',
                'kim-',
                'fritz',
                'KIM,',
                'SERIAL99',
                'feed1234',
                'ab12cd34',
                '192.168',
                'fe80',
                'aa:bb',
                '01234567',
                'Doe',
                'Ann',
                'private',
                'acct',
            ]) {
                expect(`${own} ${text.includes(own)}`).toBe(`${own} false`);
            }
            for (const kept of [
                '7.1.0',
                'kimono',
                'user space of xiaomi,apollo',
                'gpio-keys as',
                '15000000.iommu',
            ]) {
                expect(text).toContain(kept);
            }
        });

        await it('leaves out what the person plugged in', async () => {
            const cards =
                " 0 [snd ]: snd-card - snd-card\n        snd-card\n 1 [Buds ]: USB-Audio - Ann's Buds\n        Ann's Buds at usb-1\n";
            expect(clean('sound.txt', cards).trim()).toBe('0 [snd ]: snd-card - snd-card\n        snd-card');
            expect(clean('input.txt', 'N: Name="x"\nU: Uniq=0011')).toBe('N: Name="x"\nU: Uniq=');
            expect(clean('power.txt', 'POWER_SUPPLY_SERIAL_NUMBER=77')).toBe(
                'POWER_SUPPLY_SERIAL_NUMBER=<removed>',
            );
        });

        await it('is clean in no time, whatever the phone sends', async () => {
            const start = Date.now();
            for (const word of [
                'a:',
                'ab12:',
                '::',
                '[a',
                'usb 1-1: ',
                'a@',
                ' 1 [a]: USB-Audio - ',
                'kim-',
                '0-',
            ]) {
                const long = word.repeat(Math.floor(500_000 / word.length));
                for (const file of ['kernel-log.txt', 'sound.txt', 'input.txt']) clean(file, long);
            }
            expect(Date.now() - start < 10_000).toBe(true);
        });
    });

    await describe('the codename of a phone that runs Linux', async () => {
        const name = (board: string, given?: string): string => {
            try {
                return linuxCodename({ compatible: [board, 'qcom,sm8250'] }, PHONE_MODELS, given);
            } catch (error) {
                return (error as Error).message;
            }
        };
        await it('comes from the device tree, or from the person, and is no guess', async () => {
            expect(name('xiaomi,apollo')).toBe('apollon');
            expect(name('oneplus,fajita')).toBe('fajita');
            expect(name('acme,fajita')).toContain('--codename');
            expect(name('acme,thing')).toContain('acme,thing');
            expect(name('acme,thing', 'thing')).toBe('thing');
            expect(name('acme,thing', '../x')).toContain('no codename');
            expect(name('oneplus,fajita', 'enchilada')).toContain('is a fajita');
        });

        await it('comes from the model when the overlay of the bootloader took the place of the board', async () => {
            const name = (model: string, board = 'qcom,kona-mtp', given?: string): string => {
                try {
                    const compatible = [board, 'qcom,kona', 'qcom,mtp'];
                    return linuxCodename({ compatible, model }, PHONE_MODELS, given);
                } catch (error) {
                    return (error as Error).message;
                }
            };
            const real = 'Qualcomm Technologies, Inc. xiaomi apollo';
            expect(name(real)).toBe('apollon');
            expect(name(real, 'qcom,kona-mtp', 'fajita')).toContain('is a apollon');
            // Without its maker a name is a guess, and so are two of them.
            expect(name('Qualcomm Technologies, Inc. apollo')).toContain('--codename');
            expect(name('xiaomi apollo oneplus fajita')).toContain('--codename');
            expect(name('Qualcomm Technologies, Inc. acme thing')).toContain('acme thing');
            // A board that names another maker is not overruled.
            expect(name(real, 'acme,thing')).toContain('--codename');
        });
    });

    await describe('what Linux says about itself', async () => {
        await it('tells nothing from not known', async () => {
            const none = describeLinux(new Map());
            expect([none.deferred, none.firmware, none.remotes]).toStrictEqual([
                undefined,
                undefined,
                undefined,
            ]);
            const state = describeLinux(
                new Map([
                    ['deferred.txt', '# read'],
                    ['remoteproc.txt', '# read\nadsp|running|a.mbn\nslpi|offline|s.mbn'],
                    [
                        'kernel-log.txt',
                        '[1] ath11k: Direct firmware load for ath11k/a.bin failed with error -2\n[2] x: Direct firmware load for ath11k/a.bin failed with error -2',
                    ],
                    [
                        'display.txt',
                        '== /sys/class/drm/card0-DSI-1\nconnected\n1080x2400\n== /sys/class/drm/card0-DP-1\ndisconnected',
                    ],
                    ['platform-devices.txt', `/sys/bus/platform/devices/a.gpu||qcom,gpu |${BASE}/soc/gpu@1`],
                ]),
            );
            expect(state.deferred).toStrictEqual([]);
            expect(state.firmware).toStrictEqual([{ file: 'ath11k/a.bin', error: 'no such file' }]);
            expect(state.logIsCut).toBe(true);
            expect(state.connectors).toStrictEqual([
                { name: 'DSI-1', status: 'connected' },
                { name: 'DP-1', status: 'disconnected' },
            ]);
            expect(state.idle.map(({ name, node }) => [name, node])).toStrictEqual([['a.gpu', '/soc/gpu@1']]);
        });

        await it('names the system', async () => {
            const facts = new Map([
                ['os-release.txt', 'NAME="x"\nPRETTY_NAME="postmarketOS edge"\n'],
                ['kernel.txt', 'Linux version 7.1.0-sm8250 (<removed>) #1'],
            ]);
            expect(describeRelease(facts)).toBe('postmarketOS edge, Linux 7.1.0-sm8250');
        });
    });

    await describe('the state of a port', async () => {
        const android = {
            facts: new Map([
                [
                    'chips.txt',
                    chips(
                        'i2c|1-0038|ts|own_ts|maker,own-touch|/soc/i2c@a80000/ts@38',
                        'i2c|1-0040|cs35l41|cs35l41|cirrus,cs35l41|/soc/i2c@a80000/amp@40',
                        'i2c|1-0042|cs35l41|cs35l41|cirrus,cs35l41|/soc/i2c@a80000/amp@42',
                        'i2c|2-0028|nq|nq-nci|qcom,nq-nci|/soc/i2c@980000/nq@28',
                        'i2c|3-003b|p9415|p9415|idt,p9415|/soc/i2c@990000/wls@3b',
                        'i2c|4-0066|bq25970|bq2597x|ti,bq25970|',
                        'i2c|5-0010|odd|odd|maker,odd|',
                        'i2c|5-0011|other||maker,other-variant|/soc/i2c@990000/x@11',
                    ),
                ],
                ['kernel.txt', 'msm_drm.dsi_display0=qcom,panel_x:'],
                [
                    'sensors.txt',
                    '0x1) lsm6dso Accel | st | ver: 1 |\n0x2) tcs3701 Light | ams | ver: 1 |\n0x3) pedometer | q | ver: 1 |',
                ],
            ]),
        };
        const linux = new Map([
            [
                'chips.txt',
                chips(
                    'i2c|7-0038|ft|edt_ft5x06|focaltech,ft3518|/soc@0/geniqup@ac0000/i2c@a80000/touch@38',
                    'i2c|7-0040|cs35l41||cirrus,cs35l41|/soc@0/geniqup@ac0000/i2c@a80000/amp@40',
                ),
            ],
            [
                'tree-nodes.txt',
                nodes(
                    '/soc@0/geniqup@ac0000/i2c@a80000/touch@38|okay |focaltech,ft3518 ',
                    '/soc@0/geniqup@ac0000/i2c@a80000/amp@40||cirrus,cs35l41 ',
                    '/soc@0/i2c@980000|disabled |qcom,geni-i2c ',
                    '/soc@0/i2c@980000/nfc@28||nxp,nxp-nci-i2c ',
                    '/soc@0/i2c@994000/charger@66||ti,bq25970 ',
                    '/soc@0/dsi@ae94000/panel@0||maker,panel ',
                ),
            ],
            ['deferred.txt', '7-0040\ti2c: supplier not ready\n# read'],
            ['iio.txt', 'lsm6dso_accel'],
        ]);
        const say = ({ name, state, matched_by, why }: PortItem): string =>
            [name, state, matched_by ?? why ?? ''].join(' | ');

        await it('finds a chip by its wiring first, then by its name, and does not guess', async () => {
            const { items, counts, deferred, stopped } = portState(android, linux);
            expect(items.map(say).sort()).toStrictEqual(
                [
                    'maker,own-touch | driven | address',
                    'cirrus,cs35l41 | no driver | address',
                    // Its twin at the other address is no stand-in.
                    'cirrus,cs35l41 | absent | ',
                    'qcom,nq-nci | disabled | address',
                    'idt,p9415 | absent | ',
                    'ti,bq25970 | no driver | name',
                    'maker,odd | unsure | no place',
                    'qcom,panel_x | unsure | panel',
                    'lsm6dso Accel | driven | name',
                    'tcs3701 Light | unsure | behind a processor',
                ].sort(),
            );
            expect(counts).toStrictEqual({ driven: 2, 'no driver': 2, disabled: 1, absent: 2, unsure: 3 });
            expect(items.find(({ waits }) => waits !== undefined)?.waits).toBe('i2c: supplier not ready');
            expect([deferred?.length, stopped]).toStrictEqual([1, undefined]);
            expect(items.find(({ name }) => name === 'maker,own-touch')?.linux?.driver).toBe('edt_ft5x06');
        });

        await it('calls nothing missing when it has no device tree to look in, or several fit', async () => {
            const without = portState(android, new Map([['chips.txt', linux.get('chips.txt') ?? '']]));
            expect(without.counts.absent).toBe(0);
            const two = new Map([
                ['tree-nodes.txt', nodes('/a@1/charger@66||ti,bq25970 ', '/b@1/charger@66||ti,bq25970 ')],
            ]);
            const charger = portState(android, two).items.find(({ name }) => name === 'ti,bq25970');
            expect([charger?.state, charger?.why]).toStrictEqual(['unsure', 'several fit']);
        });

        await it('sorts the chips by what they are for', async () => {
            const { items } = portState(android, linux);
            const of = (purpose: string): string[] =>
                items.filter((item) => item.purpose === purpose).map(({ name }) => name);
            expect(of('touch')).toStrictEqual(['maker,own-touch']);
            expect(of('sound').length).toBe(2);
            expect(of('radio')).toStrictEqual(['qcom,nq-nci']);
            expect(of('power').sort()).toStrictEqual(['idt,p9415', 'ti,bq25970']);
        });
    });
};
