// The hardware of a phone in one page, from the facts of a capture.
//
// English, like a report: it is made to be shown to others.

import { enabledNodes, texts } from './device-tree.js';
import type { TreeNode } from './device-tree.js';
import type { PhoneCapture } from './capture.js';
import { MAINLINE_VERSION } from './data/mainline.js';
import { describeLinux, isLinux } from './linux-state.js';
import type { LinuxState } from './linux-state.js';
import { findMainline, findProcessor } from './mainline.js';
import type { Mainline, MainlineProcessor } from './mainline.js';

export interface Chip {
    readonly bus: string;
    readonly address: string;
    readonly name: string;
    /** The driver that took it; without one the chip may not be there at all. */
    readonly driver?: string;
    /** Its place in the device tree, where the capture has it. */
    readonly node?: string;
    readonly compatible: readonly string[];
    readonly mainline?: Mainline;
}

/** A part that has no place on a bus the kernel shows, by the name the phone gives it. */
export interface Part {
    readonly name: string;
    readonly mainline?: Mainline;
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
    readonly sensors: readonly Part[];
    /** Chips only the device tree names. It lists those of all variants of the phone. */
    readonly parts: readonly Part[];
    readonly processor?: MainlineProcessor;
    readonly sound: readonly string[];
    readonly power: readonly string[];
    readonly cameras: number;
    readonly modules: readonly string[];
    /** How many parts the device tree switches on, and how many kinds. */
    readonly nodes: number;
    readonly kinds: readonly string[];
    /** Only from a phone that ran Linux. */
    readonly linux?: LinuxState;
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
        ?.slice(name.length + 5, -1)
        // People see it in a terminal, which it must not steer.
        .replace(/\p{Cc}/gu, '?') ?? '';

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

function partOf(name: string, compatible: readonly string[] = []): Part {
    const mainline = findMainline([...compatible, name]);
    return { name, ...(mainline !== undefined && { mainline }) };
}

/** The path of a node, without the place the kernel shows the tree at. */
export const nodePath = (path: string): string =>
    path.trim().replace(/^\/(?:sys\/firmware|proc)\/(?:devicetree\/base|device-tree)(?=\/|$)/, '');

/** Everything Qualcomm names is part of its processor, but for the chips beside it. */
export const isChip = (kind: string): boolean =>
    /[a-z]{2,}\d{3}/i.test(kind) &&
    (kind.startsWith('qcom,')
        ? /^qcom,(ext-)?(wcd|wsa|pm\d|smb|qca|wcn|sdx)/.test(kind)
        : !/^(arm|android|snps|mediatek|samsung|google|sprd|qcom)[,-]/.test(kind));

/** `/sys/bus/i2c/devices/1-0040|cs35l41|cs35l41-i2c|cirrus,cs35l41`; an adapter is no chip. */
export function parseChips(facts: Facts): Chip[] {
    return lines(facts, 'chips.txt').flatMap((line): Chip[] => {
        const [path = '', name = '', driver = '', compatible = '', node = ''] = line.split('|');
        const [, bus, address] = /^\/sys\/bus\/([\w-]+)\/devices\/([^/]+)$/.exec(path) ?? [];
        if (bus === undefined || address === undefined || /^((i2c|spi|i3c)-|serial)\d+$/.test(address))
            return [];
        const names = compatible.split(' ').filter(Boolean);
        return [
            {
                bus,
                address,
                ...partOf(name.trim(), names),
                ...(driver !== '' && { driver }),
                ...(node.trim() !== '' && { node: nodePath(node) }),
                compatible: names,
            },
        ];
    });
}

/** `0x00000001) pedometer  Wakeup | qualcomm | ver: 1 | …`: most sensors are there twice. */
function parseSensors(facts: Facts): Part[] {
    const names = unique(
        lines(facts, 'sensors.txt').flatMap((line) => {
            const [, name] = /^0x[0-9a-f]+\) ([^|]+)\|/i.exec(line) ?? [];
            if (name === undefined || !line.includes('ver:')) return [];
            return name
                .trim()
                .replace(/ (?:non-)?wakeup$/i, '')
                .trim();
        }),
    );
    return names.map((name) => partOf(name));
}

export function describeHardware(facts: Facts, tree?: TreeNode): Hardware {
    const nodes = tree === undefined ? [] : enabledNodes(tree);
    const kernel = facts.get('kernel.txt') ?? '';
    const panel = /msm_drm\.dsi_display0=([^:\s]+)/.exec(kernel)?.[1];
    const kinds = unique(nodes.flatMap((node) => texts(node, 'compatible').slice(0, 1))).sort();
    const chips = parseChips(facts);
    const placed = new Set(chips.flatMap(({ compatible }) => compatible));
    const compatible = tree === undefined ? [] : texts(tree, 'compatible');
    // Mainline ends the list of a board with its processor; the tree of a maker has names of its own.
    const [maker = '', chip = ''] = [compatible[0]?.split(',')[0], compatible.at(-1)?.split(',')[1]];
    const linux = isLinux(facts);
    const platform = linux ? chip : property(facts, 'ro.board.platform');
    const makers = linux
        ? [maker]
        : ['ro.product.manufacturer', 'ro.product.brand'].map((name) => property(facts, name));
    const processor = findProcessor(platform, makers);
    return {
        platform,
        ...(processor !== undefined && { processor }),
        kernel: /^Linux version (\S+)/.exec(kernel)?.[1] ?? '',
        model: tree === undefined ? '' : (texts(tree, 'model')[0] ?? ''),
        compatible,
        ...(panel !== undefined && { panel }),
        chips,
        parts: kinds.filter((kind) => isChip(kind) && !placed.has(kind)).map((kind) => partOf(kind, [kind])),
        inputs: all(facts, 'input.txt', /^N: Name="(.*)"/),
        sensors: parseSensors(facts),
        sound: all(facts, 'sound.txt', /^\s*\d+ \[\w+\s*\]: (.+)$/),
        power: all(facts, 'power.txt', /^POWER_SUPPLY_NAME=(.+)$/),
        cameras: Number(/^Number of camera devices: (\d+)/m.exec(facts.get('cameras.txt') ?? '')?.[1] ?? 0),
        modules: all(facts, 'modules.txt', /^(\S+) /),
        nodes: nodes.length,
        kinds,
        ...(linux && { linux: describeLinux(facts) }),
    };
}

const listed = (title: string, names: readonly string[]): string[] =>
    names.length === 0 ? [] : ['', `## ${title}`, '', ...names.map((name) => `- ${name}`)];

const inMainline = ({ mainline }: Part): string => {
    if (mainline === undefined) return '-';
    const { match, compatible, driver } = mainline;
    return `${match === 'same' ? '' : 'similar: '}${compatible} (${driver})`;
};

const withMainline = (part: Part): string =>
    part.mainline === undefined ? part.name : `${part.name}: in Linux ${inMainline(part)}`;

/** How much of the work is done already, for somebody who thinks about a port to mainline. */
function mainlineText({ platform, processor }: Hardware): string {
    if (processor === undefined) return `no board with the processor ${platform || 'of this phone'}`;
    const { name, boards } = processor;
    return `the processor is ${name}, and ${boards.length} boards use it: ${boards.slice(0, 8).join(', ')}`;
}

function linuxSections(state: LinuxState | undefined): string[] {
    if (state === undefined) return [];
    const { deferred, remotes, firmware, idle, connectors, videos, iio } = state;
    return [
        ...listed(
            'Display connectors',
            connectors.map(({ name, status }) => `${name}: ${status}`),
        ),
        ...listed('Video devices', videos),
        ...listed('Sensors the kernel reads', iio),
        ...listed(
            'Remote processors',
            (remotes ?? []).map(({ name, state: now }) => `${name}: ${now}`),
        ),
        ...listed(
            'Drivers that wait',
            (deferred ?? []).map(({ device, reason }) => `${device}: ${reason}`),
        ),
        ...listed(
            'Firmware that did not load',
            (firmware ?? []).map(({ file, error }) => `${file}: ${error}`),
        ),
        ...listed(
            'Platform devices without a driver (for some that is normal)',
            idle.map(({ name, compatible }) => `${name}: ${compatible}`),
        ),
    ];
}

/** The page as Markdown. */
export function hardwareText(capture: PhoneCapture, hardware: Hardware): string {
    const chip = ({ bus, address, name, driver, compatible, mainline }: Chip): string =>
        `| ${bus} ${address} | ${name} | ${driver ?? '-'} | ${compatible.join(' ')} | ${inMainline({ name, mainline })} |`;
    const table = (title: string, chips: readonly Chip[]): string[] =>
        chips.length === 0
            ? []
            : [
                  '',
                  `## ${title}`,
                  '',
                  `| Place | Name | Driver | compatible | Linux ${MAINLINE_VERSION} |`,
                  '| --- | --- | --- | --- | --- |',
                  ...chips.map(chip),
              ];
    const facts: [string, string][] = [
        ['System', capture.system],
        ['Drivers', capture.drivers],
        ['Platform', hardware.platform],
        ['Kernel', hardware.kernel],
        [`Mainline Linux ${MAINLINE_VERSION}`, mainlineText(hardware)],
        ['Device tree', [hardware.model, ...hardware.compatible].filter(Boolean).join(', ')],
        ['Display panel', hardware.panel ?? ''],
        ['Cameras', hardware.cameras === 0 ? '' : String(hardware.cameras)],
    ];
    return [
        `# ${capture.codename}: hardware`,
        '',
        `Read by Phone Bench on ${capture.createdAt.slice(0, 10)}${capture.root ? '' : ', without root'}.`,
        `"Linux" is the mainline kernel. "similar" means that it knows the part number: a hint where to look.`,
        '',
        ...facts.filter(([, value]) => value !== '').map(([name, value]) => `- ${name}: ${value}`),
        ...table(
            'Chips with a driver',
            hardware.chips.filter(({ driver }) => driver !== undefined),
        ),
        ...table(
            hardware.linux === undefined
                ? 'Chips without a driver (often another variant of the phone)'
                : 'Chips without a driver',
            hardware.chips.filter(({ driver }) => driver === undefined),
        ),
        ...listed('Input', hardware.inputs),
        ...listed('Sound', hardware.sound),
        ...listed('Sensors', hardware.sensors.map(withMainline)),
        ...listed(
            hardware.linux === undefined
                ? 'Chips only the device tree names (of all variants of the phone)'
                : 'Chips only the device tree names',
            hardware.parts.map(withMainline),
        ),
        ...listed('Power', hardware.power),
        ...linuxSections(hardware.linux),
        ...listed('Kernel modules', hardware.modules),
        ...listed(`Device tree: ${hardware.nodes} parts are switched on, of these kinds`, hardware.kinds),
        '',
    ]
        .join('\n')
        .replace(/[^\P{Cc}\n]/gu, '?');
}
