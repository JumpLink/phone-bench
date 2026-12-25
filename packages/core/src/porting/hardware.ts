// The hardware of a phone in one page, from the facts of a capture.
//
// English, like a report: it is made to be shown to others.

import { enabledNodes, texts } from './device-tree.js';
import type { TreeNode } from './device-tree.js';
import type { PhoneCapture } from './capture.js';

export interface Chip {
    readonly bus: string;
    readonly address: string;
    readonly name: string;
    /** The driver that took it; without one the chip may not be there at all. */
    readonly driver?: string;
    readonly compatible: readonly string[];
}

export interface Hardware {
    readonly platform: string;
    readonly kernel: string;
    /** The names the device tree gives the phone, and its chip. */
    readonly model: string;
    readonly compatible: readonly string[];
    readonly panel?: string;
    readonly chips: readonly Chip[];
    readonly inputs: readonly string[];
    readonly sensors: readonly string[];
    readonly sound: readonly string[];
    readonly power: readonly string[];
    readonly cameras: number;
    readonly modules: readonly string[];
    /** How many parts the device tree switches on, and how many kinds. */
    readonly nodes: number;
    readonly kinds: readonly string[];
}

type Facts = ReadonlyMap<string, string>;

const lines = (facts: Facts, file: string): string[] =>
    (facts.get(file) ?? '').split(/\r?\n/).filter((line) => line.trim() !== '');
const all = (facts: Facts, file: string, pattern: RegExp): string[] =>
    lines(facts, file).flatMap((line) => pattern.exec(line)?.[1]?.trim() ?? []);
const unique = (names: readonly string[]): string[] => [...new Set(names)];

const property = (facts: Facts, name: string): string =>
    lines(facts, 'properties.txt')
        .find((line) => line.startsWith(`[${name}]: [`))
        ?.slice(name.length + 5, -1) ?? '';

/**
 * The system the facts come from and where its drivers come from. LineageOS shows the build
 * fingerprint of the maker, so that one does not say which system runs.
 */
export function describeSystem(facts: Facts): Pick<PhoneCapture, 'system' | 'drivers'> {
    const first = (...names: readonly string[]): string =>
        names.map((name) => property(facts, name)).find((value) => value !== '') ?? '';
    const lineage = property(facts, 'ro.lineage.version');
    const release = property(facts, 'ro.build.version.release');
    const version =
        lineage === ''
            ? first('ro.modversion', 'ro.build.version.incremental', 'ro.build.display.id')
            : `LineageOS ${lineage}`;
    return {
        system: [version, release && `Android ${release}`].filter(Boolean).join(', '),
        drivers: first('ro.vendor.build.fingerprint', 'ro.build.fingerprint'),
    };
}

/** `/sys/bus/i2c/devices/1-0040|cs35l41|cs35l41-i2c|cirrus,cs35l41`; an adapter is no chip. */
function parseChips(facts: Facts): Chip[] {
    return lines(facts, 'chips.txt').flatMap((line): Chip[] => {
        const [path = '', name = '', driver = '', compatible = ''] = line.split('|');
        const [, bus, address] = /^\/sys\/bus\/([\w-]+)\/devices\/([^/]+)$/.exec(path) ?? [];
        if (bus === undefined || address === undefined || /^(i2c|spi|i3c)-\d+$/.test(address)) return [];
        return [
            {
                bus,
                address,
                name: name.trim(),
                ...(driver !== '' && { driver }),
                compatible: compatible.split(' ').filter(Boolean),
            },
        ];
    });
}

/** `0x00000001) pedometer  Wakeup | qualcomm | ver: 1 | …`: most sensors are there twice. */
function parseSensors(facts: Facts): string[] {
    return unique(
        lines(facts, 'sensors.txt').flatMap((line) => {
            const [, name] = /^0x[0-9a-f]+\) ([^|]+)\|/i.exec(line) ?? [];
            if (name === undefined || !line.includes('ver:')) return [];
            return name
                .trim()
                .replace(/ (?:non-)?wakeup$/i, '')
                .trim();
        }),
    );
}

export function describeHardware(facts: Facts, tree?: TreeNode): Hardware {
    const nodes = tree === undefined ? [] : enabledNodes(tree);
    const kernel = facts.get('kernel.txt') ?? '';
    const panel = /msm_drm\.dsi_display0=([^:\s]+)/.exec(kernel)?.[1];
    return {
        platform: property(facts, 'ro.board.platform'),
        kernel: /^Linux version (\S+)/.exec(kernel)?.[1] ?? '',
        model: tree === undefined ? '' : (texts(tree, 'model')[0] ?? ''),
        compatible: tree === undefined ? [] : texts(tree, 'compatible'),
        ...(panel !== undefined && { panel }),
        chips: parseChips(facts),
        inputs: all(facts, 'input.txt', /^N: Name="(.*)"/),
        sensors: parseSensors(facts),
        sound: all(facts, 'sound.txt', /^\s*\d+ \[\w+\s*\]: (.+)$/),
        power: all(facts, 'power.txt', /^POWER_SUPPLY_NAME=(.+)$/),
        cameras: Number(/^Number of camera devices: (\d+)/m.exec(facts.get('cameras.txt') ?? '')?.[1] ?? 0),
        modules: all(facts, 'modules.txt', /^(\S+) /),
        nodes: nodes.length,
        kinds: unique(nodes.flatMap((node) => texts(node, 'compatible').slice(0, 1))).sort(),
    };
}

const listed = (title: string, names: readonly string[]): string[] =>
    names.length === 0 ? [] : ['', `## ${title}`, '', ...names.map((name) => `- ${name}`)];

/** The page as Markdown. */
export function hardwareText(capture: PhoneCapture, hardware: Hardware): string {
    const chip = ({ bus, address, name, driver, compatible }: Chip): string =>
        `| ${bus} ${address} | ${name} | ${driver ?? '-'} | ${compatible.join(' ')} |`;
    const table = (title: string, chips: readonly Chip[]): string[] =>
        chips.length === 0
            ? []
            : [
                  '',
                  `## ${title}`,
                  '',
                  '| Place | Name | Driver | compatible |',
                  '| --- | --- | --- | --- |',
                  ...chips.map(chip),
              ];
    const facts: [string, string][] = [
        ['System', capture.system],
        ['Drivers', capture.drivers],
        ['Platform', hardware.platform],
        ['Kernel', hardware.kernel],
        ['Device tree', [hardware.model, ...hardware.compatible].filter(Boolean).join(', ')],
        ['Display panel', hardware.panel ?? ''],
        ['Cameras', hardware.cameras === 0 ? '' : String(hardware.cameras)],
    ];
    return [
        `# ${capture.codename}: hardware`,
        '',
        `Read by Phone Bench on ${capture.createdAt.slice(0, 10)}${capture.root ? '' : ', without root'}.`,
        '',
        ...facts.filter(([, value]) => value !== '').map(([name, value]) => `- ${name}: ${value}`),
        ...table(
            'Chips with a driver',
            hardware.chips.filter(({ driver }) => driver !== undefined),
        ),
        ...table(
            'Chips without a driver (often another variant of the phone)',
            hardware.chips.filter(({ driver }) => driver === undefined),
        ),
        ...listed('Input', hardware.inputs),
        ...listed('Sound', hardware.sound),
        ...listed('Sensors', hardware.sensors),
        ...listed('Power', hardware.power),
        ...listed('Kernel modules', hardware.modules),
        ...listed(`Device tree: ${hardware.nodes} parts are switched on, of these kinds`, hardware.kinds),
        '',
    ].join('\n');
}
