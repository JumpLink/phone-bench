// How far Linux is on a phone: every chip Android proves, and what Linux does with it.
//
// THE PROOF. The device tree of a maker lists the chips of all variants. Only one with a driver under
// Android is surely in this phone, so only those are asked for.
//
// THE MATCH. Two kernels number their buses and name their chips differently. What stays is the wiring:
// the controller has the same address in memory, and the chip the same address on its bus. So
// `i2c@a80000` and 0x40 is one chip under any name. Without that place the names decide, and only when
// one chip fits. Everything else is `unsure` and never counted as missing.

import type { TreeNode } from './device-tree.js';
import { enabledNodes, texts } from './device-tree.js';
import { describeHardware, nodePath, parseChips } from './hardware.js';
import type { Chip } from './hardware.js';
import { describeLinux } from './linux-state.js';
import type { LinuxState } from './linux-state.js';
import { findMainline, partsOf, sameFamily } from './mainline.js';
import type { Mainline } from './mainline.js';

/** `driven` says that a driver took the chip, not that anybody tried what it does. */
export type PortState = 'driven' | 'no driver' | 'disabled' | 'absent' | 'unsure';
export const PORT_STATES: readonly PortState[] = ['driven', 'no driver', 'disabled', 'absent', 'unsure'];

export type Purpose =
    | 'display'
    | 'touch'
    | 'sound'
    | 'sensors'
    | 'cameras'
    | 'radio'
    | 'power'
    | 'storage'
    | 'other';
export const PURPOSES: readonly Purpose[] = [
    'display',
    'touch',
    'sound',
    'sensors',
    'cameras',
    'radio',
    'power',
    'storage',
    'other',
];

export interface PortItem {
    readonly purpose: Purpose;
    /** What Android calls it, and where it is there. */
    readonly name: string;
    readonly place?: string;
    readonly state: PortState;
    /** What Linux calls it. */
    readonly linux?: { readonly name: string; readonly node?: string; readonly driver?: string };
    readonly matched_by?: 'address' | 'name';
    /** Why its driver waits. */
    readonly waits?: string;
    /** Why the bench cannot say more. */
    readonly why?: 'several fit' | 'no place' | 'no list' | 'behind a processor' | 'panel' | 'cameras';
    /** The driver of mainline, for one that has none here. */
    readonly mainline?: Mainline;
}

export interface PortReport {
    readonly items: readonly PortItem[];
    readonly counts: Readonly<Record<PortState, number>>;
    readonly deferred?: LinuxState['deferred'];
    readonly firmware?: LinuxState['firmware'];
    /** The remote processors that do not run. */
    readonly stopped?: LinuxState['remotes'];
    readonly log_is_cut: boolean;
}

type Facts = ReadonlyMap<string, string>;

const DRIVER_PURPOSES: readonly (readonly [Purpose, RegExp])[] = [
    ['touch', /^drivers\/(input\/touchscreen|hid)\//],
    ['sound', /^(sound|drivers\/soundwire)\//],
    ['display', /^drivers\/(gpu|video)\//],
    ['cameras', /^drivers\/(media|staging\/media)\/|^drivers\/leds\/flash\//],
    ['sensors', /^drivers\/(iio|hwmon)\//],
    ['radio', /^drivers\/(bluetooth|nfc|net)\//],
    ['power', /^drivers\/(power|regulator|usb|extcon|mfd)\//],
    ['storage', /^drivers\/(mmc|ufs|mtd|nvme)\//],
];

/** By the names makers use, for what mainline does not know. A hint for the order of a list, no more. */
const NAME_PURPOSES: readonly (readonly [Purpose, RegExp])[] = [
    [
        'touch',
        /touch|goodix|gt9\d|gt[-_]?\w*ts|focaltech|ft[358]\d{3}|\bfts|nvt|nt36|synaptics|himax|spi-for-tp/,
    ],
    ['cameras', /cam|ois|actuator|flash|imx\d{3}|ov\d{4,}|s5k/],
    ['sound', /cs35l|tfa9|wcd\d|wsa\d|aw88|codec|smartpa|swr|speaker|fsa4480/],
    ['radio', /nfc|pn5\d|nq-|sn\d00|qca\d|wcn\d|bluetooth|wlan|wifi|sdx\d/],
    [
        'power',
        /charger|bq2|smb\d|p9415|p938|idt|wls|wireless-power|ln8000|battery|fuel|gauge|max17|typec|pmic|pm\d{3,}|tps\d|rt\d{4}|regulator|usbpd/,
    ],
    ['display', /panel|backlight|lcd|dsi|lm36|ktz|bias/],
    ['sensors', /tcs|stk|als|prox|accel|gyro|magn|baro|lsm6|bmi\d|icm|ak0|hall|tmp1/],
    ['storage', /ufs|emmc|sdhci/],
];

export function purposeOf(names: readonly string[], mainline = findMainline(names)): Purpose {
    const known = DRIVER_PURPOSES.find(([, pattern]) => pattern.test(mainline?.driver ?? ''))?.[0];
    const text = names.join(' ').toLowerCase();
    return known ?? NAME_PURPOSES.find(([, pattern]) => pattern.test(text))?.[0] ?? 'other';
}

/** `i2c@a80000` out of a path, when its number is an address in memory and not the channel of a switch. */
function controllerOf(path: string): string | undefined {
    const [, kind, address = ''] = /\/([a-z0-9]+)[\w-]*@([0-9a-f]+)\/[^/]+$/i.exec(path) ?? [];
    return kind !== undefined && address.length >= 5 ? `${kind}@${address.replace(/^0+/, '')}` : undefined;
}

const unitOf = (path: string): string | undefined =>
    /@([0-9a-f]+)$/i
        .exec(path)?.[1]
        ?.toLowerCase()
        .replace(/^0+(?=.)/, '');

/** The address of a chip on its bus, out of `1-0040` or `spi0.1`. */
function busUnit({ bus, address }: Pick<Chip, 'bus' | 'address'>): string | undefined {
    const unit =
        bus === 'i2c' ? /^\d+-([0-9a-f]{4})$/.exec(address)?.[1] : /^spi\d+\.(\d+)$/.exec(address)?.[1];
    if (unit === undefined) return undefined;
    return bus === 'spi' ? Number(unit).toString(16) : unit.replace(/^0+(?=.)/, '');
}

function placeOf(path: string, unit = unitOf(path)): string | undefined {
    const controller = controllerOf(path);
    return controller === undefined || unit === undefined ? undefined : `${controller}/${unit}`;
}

/** The place of a chip of Android. An older capture does not name its node: then the tree has to, and only once. */
function androidPlace(chip: Chip, tree: TreeNode | undefined): string | undefined {
    const unit = busUnit(chip);
    if (chip.node !== undefined) return placeOf(chip.node, unit);
    if (tree === undefined || unit === undefined) return undefined;
    const places = enabledNodes(tree)
        .filter((node) => texts(node, 'compatible').some((name) => chip.compatible.includes(name)))
        .filter(({ path }) => unitOf(path) === unit)
        .map(({ path }) => placeOf(path))
        .filter((place) => place?.startsWith(chip.bus));
    return new Set(places).size === 1 ? places[0] : undefined;
}

/** One entry of Linux: a node of its device tree, a device, or both. */
interface Entry {
    readonly names: readonly string[];
    readonly node?: string;
    readonly place?: string;
    readonly device?: string;
    readonly driver?: string;
    readonly disabled: boolean;
}

function linuxEntries(facts: Facts, { platform }: LinuxState): Entry[] {
    const devices = new Map<string, { device: string; driver?: string }>();
    const loose: Entry[] = [];
    for (const { node, name, driver } of platform) {
        devices.set(node, { device: name, ...(driver !== undefined && { driver }) });
    }
    for (const chip of parseChips(facts)) {
        const { node, address, driver, compatible, name } = chip;
        const one = { device: address, ...(driver !== undefined && { driver }) };
        if (node !== undefined) {
            // The functions of a chip can share its node; one with a driver speaks for all.
            if (devices.get(node)?.driver === undefined) devices.set(node, one);
        } else loose.push({ names: [...compatible, name].filter(Boolean), ...one, disabled: false });
    }
    const lines = (facts.get('tree-nodes.txt') ?? '').split(/\r?\n/).map((line) => line.split('|'));
    const off = lines
        .filter(([, status = '']) => !['', 'ok', 'okay'].includes(status.trim()))
        .map(([path = '']) => nodePath(path));
    const switchedOff = new Set(off);
    const isOff = (path: string): boolean => {
        for (let at = path; at !== ''; at = at.slice(0, Math.max(0, at.lastIndexOf('/')))) {
            if (switchedOff.has(at)) return true;
        }
        return false;
    };
    const nodes = lines.flatMap(([raw = '', , compatible = '']): Entry[] => {
        const node = nodePath(raw);
        const names = compatible.split(' ').filter(Boolean);
        if (names.length === 0) return [];
        const place = placeOf(node);
        return [
            {
                names,
                node,
                ...(place !== undefined && { place }),
                ...devices.get(node),
                disabled: isOff(node),
            },
        ];
    });
    return [...nodes, ...loose];
}

/** Names of processors are in the names of all their parts, so they prove nothing. */
const PROCESSOR = /^(?:sm|sdm|msm|sc|apq|qcs|mt|exynos)\d{3,}\w?$/;
const chipParts = (names: readonly string[]): string[] =>
    names
        .flatMap((name) => partsOf(name.slice(name.indexOf(',') + 1)))
        .filter((part) => !PROCESSOR.test(part));

/** Whether two lists of names can mean one kind of chip. */
function alike(first: readonly string[], second: readonly string[]): boolean {
    if (first.some((name) => name.includes(',') && second.includes(name))) return true;
    const others = chipParts(second);
    return chipParts(first).some((part) =>
        others.some((other) => sameFamily(part, other) || sameFamily(other, part)),
    );
}

const stateOf = ({ driver, disabled }: Entry): PortState => {
    if (driver !== undefined) return 'driven';
    return disabled ? 'disabled' : 'no driver';
};

const linuxOf = ({ names, node, driver }: Entry): NonNullable<PortItem['linux']> => ({
    name: names[0] ?? '-',
    ...(node !== undefined && { node }),
    ...(driver !== undefined && { driver }),
});

interface Wanted {
    readonly chip: Chip;
    readonly names: readonly string[];
    readonly place?: string;
}

/** The parts Android names without a place on a bus: the panel and the sensors behind their own processor. */
function looseParts(android: Facts, linux: LinuxState, entries: readonly Entry[]): PortItem[] {
    const { panel, sensors, cameras } = describeHardware(android);
    const items: PortItem[] = [];
    if (panel !== undefined) {
        const panels = entries.filter(({ node }) => /\/panel(@[^/]*)?$/.test(node ?? ''));
        const [only] = panels;
        items.push({
            purpose: 'display',
            name: panel,
            state: 'unsure',
            why: 'panel',
            ...(panels.length === 1 && only !== undefined && { linux: linuxOf(only) }),
        });
    }
    // Most of them are sums of others, such as a step counter. A part number is a chip.
    for (const { name } of sensors.filter((one) => chipParts([one.name]).length > 0)) {
        const found = linux.iio.filter((one) => alike([name], [one]));
        items.push({
            purpose: 'sensors',
            name,
            ...(found.length > 0
                ? { state: 'driven' as const, linux: { name: found[0] ?? '' }, matched_by: 'name' as const }
                : { state: 'unsure' as const, why: 'behind a processor' as const }),
        });
    }
    if (cameras > 0) {
        items.push({ purpose: 'cameras', name: `${cameras} cameras`, state: 'unsure', why: 'cameras' });
    }
    return items;
}

/** Compares what Android proves with what Linux does. */
export function portState(android: { facts: Facts; tree?: TreeNode }, linuxFacts: Facts): PortReport {
    const linux = describeLinux(linuxFacts);
    const entries = linuxEntries(linuxFacts, linux);
    const hasTree = entries.some(({ node }) => node !== undefined);
    const wanted = parseChips(android.facts)
        .filter(({ driver }) => driver !== undefined && driver !== 'dummy')
        .map((chip): Wanted => {
            const place = androidPlace(chip, android.tree);
            return {
                chip,
                names: [...chip.compatible, chip.name].filter(Boolean),
                ...(place !== undefined && { place }),
            };
        });

    const byPlace = new Map<string, Entry[]>();
    for (const one of entries) {
        if (one.place !== undefined) byPlace.set(one.place, [...(byPlace.get(one.place) ?? []), one]);
    }
    /** Of several nodes at one place the kernel uses the one that is switched on. */
    const at = (place: string | undefined): Entry | undefined => {
        const there = byPlace.get(place ?? '') ?? [];
        return there.find(({ disabled }) => !disabled) ?? there[0];
    };
    const taken = new Set(wanted.flatMap(({ place }) => at(place) ?? []));
    const fitting = new Map(
        wanted
            .filter(({ place }) => at(place) === undefined)
            .map((one) => [
                one,
                entries.filter((entry) => !taken.has(entry) && alike(one.names, entry.names)),
            ]),
    );
    const claims = (entry: Entry): number =>
        [...fitting.values()].filter((entriesOf) => entriesOf.includes(entry)).length;

    const answer = (one: Wanted): Pick<PortItem, 'state' | 'linux' | 'matched_by' | 'why' | 'waits'> => {
        const found = (entry: Entry, matched_by: 'address' | 'name') => {
            const { device } = entry;
            const waits = linux.deferred?.find((late) => late.device === device)?.reason;
            return {
                state: stateOf(entry),
                linux: linuxOf(entry),
                matched_by,
                ...(waits !== undefined && { waits }),
            };
        };
        const there = at(one.place);
        if (there !== undefined) return found(there, 'address');
        const fits = fitting.get(one) ?? [];
        const [only] = fits;
        if (only !== undefined) {
            return fits.length === 1 && claims(only) === 1
                ? found(only, 'name')
                : { state: 'unsure', why: 'several fit' };
        }
        if (!hasTree) return { state: 'unsure', why: 'no list' };
        return one.place === undefined ? { state: 'unsure', why: 'no place' } : { state: 'absent' };
    };

    const items = [
        ...wanted.map((one): PortItem => {
            const result = answer(one);
            const mainline = findMainline(one.names);
            return {
                purpose: purposeOf(one.names, mainline),
                name: one.chip.compatible[0] ?? one.chip.name,
                place: one.place ?? `${one.chip.bus} ${one.chip.address}`,
                ...result,
                ...(result.state !== 'driven' && mainline !== undefined && { mainline }),
            };
        }),
        ...looseParts(android.facts, linux, entries),
    ].map((item) => ({ ...item, name: item.name.replace(/\p{Cc}/gu, '?') }));
    const counts = Object.fromEntries(
        PORT_STATES.map((state) => [state, items.filter((item) => item.state === state).length]),
    ) as Record<PortState, number>;
    return {
        items: PURPOSES.flatMap((purpose) => items.filter((item) => item.purpose === purpose)),
        counts,
        ...(linux.deferred !== undefined && { deferred: linux.deferred }),
        ...(linux.firmware !== undefined && { firmware: linux.firmware }),
        ...(linux.remotes !== undefined && {
            // `attached`: the bootloader started it, and Linux took it over.
            stopped: linux.remotes.filter(({ state }) => state !== 'running' && state !== 'attached'),
        }),
        log_is_cut: linux.logIsCut,
    };
}
