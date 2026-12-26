// What the bench asks a phone that runs Linux, and what it takes out of the answers.
//
// Read only, and as any user: a question that only root may ask has no answer then. The commands hold no
// single quote, like those for Android.

import { InstallError } from '../systems/errors.js';
import { UsageError } from '../errors.js';
import { _, fmt } from '../i18n.js';
import { matchPhone } from '../systems/match.js';
import type { PhoneModel } from '../systems/types.js';
import { BUSES, TEXT_FACTS, chipsOn, cleanFact, each, maskBytes } from './capture.js';
import type { Fact } from './capture.js';
import { parseDeviceTree } from './device-tree.js';
import type { TreeNode } from './device-tree.js';

const TREE = '/sys/firmware/devicetree/base';

/** Android facts that mean the same here. Partitions and mounts are left out: they name disks and shares of the person. */
const SHARED = [
    'kernel.txt',
    'modules.txt',
    'interrupts.txt',
    'memory-map.txt',
    'input.txt',
    'sound.txt',
    'display.txt',
    'lights.txt',
    'thermal.txt',
    'power.txt',
    'regulators.txt',
];

/** As root the tree the bootloader handed over, else the one the kernel shows, when the phone has `dtc`. */
export const LINUX_TREE: Fact = {
    file: 'device-tree.dtb',
    command: `cat /sys/firmware/fdt 2>/dev/null || dtc -q -I fs -O dtb ${TREE}`,
};

// A line with `#` first says that the question was answered, also when there is nothing to tell.
export const LINUX_FACTS: readonly Fact[] = [
    ...TEXT_FACTS.filter(({ file }) => SHARED.includes(file)),
    { file: 'os-release.txt', command: 'cat /etc/os-release' },
    {
        file: 'kernel-config.txt',
        command: 'zcat /proc/config.gz 2>/dev/null || cat /boot/config-$(uname -r)',
    },
    {
        file: 'kernel-log.txt',
        command: 'dmesg || journalctl -k -b -q --no-pager --no-hostname -o short-monotonic',
    },
    { file: 'chips.txt', command: chipsOn([...BUSES, 'spmi', 'serial', 'mipi-dsi', 'pci']) },
    {
        file: 'tree-nodes.txt',
        command: `find ${TREE} -name compatible -o -name status | sed "s,/[^/]*$,," | sort -u | while read -r d; do echo "$d|$(tr "\\0" " " 2>/dev/null < $d/status)|$(tr "\\0" " " 2>/dev/null < $d/compatible)"; done`,
    },
    {
        file: 'platform-devices.txt',
        command: each(
            '/sys/bus/platform/devices/*',
            '[ -e $d/of_node/compatible ] && echo "$d|$(readlink $d/driver | sed "s,.*/,,")|$(tr "\\0" " " < $d/of_node/compatible)|$(readlink -f $d/of_node)"',
        ),
    },
    {
        file: 'deferred.txt',
        command: 'cat /sys/kernel/debug/devices_deferred && echo "# read"',
    },
    {
        file: 'remoteproc.txt',
        command: `[ -d /sys/class/remoteproc ] && echo "# read"; ${each(
            '/sys/class/remoteproc/*',
            'echo "$(cat $d/name)|$(cat $d/state)|$(cat $d/firmware 2>/dev/null)"',
        )}`,
    },
    {
        // A camera on the USB port belongs to the person.
        file: 'video.txt',
        command: each(
            '/sys/class/video4linux/*',
            'case $(readlink -f $d) in */usb[0-9]*) continue;; esac; echo "$d|$(cat $d/name)"',
        ),
    },
    { file: 'iio.txt', command: each('/sys/bus/iio/devices/iio:device*', 'cat $d/name') },
];

/** Who the phone and its people are, so that it can be taken out, and which model it is. Never stored. */
export const LINUX_IDENTITY = [
    'echo "uid=$(id -u)"',
    'echo "name=$(id -un)"',
    'echo "name=$(uname -n)"',
    'echo "secret=$(cat /etc/machine-id 2>/dev/null)"',
    `echo "secret=$(tr -d "\\0" 2>/dev/null < ${TREE}/serial-number)"`,
    `echo "model=$(tr "\\0" " " 2>/dev/null < ${TREE}/model)"`,
    `echo "compatible=$(tr "\\0" " " 2>/dev/null < ${TREE}/compatible)"`,
    'echo "cmdline=$(cat /proc/cmdline 2>/dev/null)"',
    'while IFS=: read -r n _ u _ g _; do if [ "$u" -ge 1000 ] && [ "$u" -lt 60000 ]; then echo "name=$n"; echo "name=$g"; fi; done < /etc/passwd',
].join('; ');

export interface LinuxIdentity {
    readonly root: boolean;
    readonly model: string;
    readonly compatible: readonly string[];
    /** Serial numbers and the like: they go wherever they are. */
    readonly secrets: readonly string[];
    /** Names of people and of the phone: they go where they stand as a word. */
    readonly names: readonly string[];
}

/** Names a system gives by itself. Without them no log could say `user` or `phone`. */
const NOBODY = new Set(
    'root user users phone mobile default defaultuser localhost localdomain local home linux debian mobian alarm arch archlinux alpine postmarketos fedora ubuntu manjaro droidian furios nixos nobody nogroup android system admin the and'.split(
        ' ',
    ),
);

const words = (text: string): string[] => text.split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The kernel's command line names the phone like that of Android does. */
const OWN_VALUE = /(?<![\w.])[\w.]*(?:serial(?:_?no|_?number)?|cpuid|chipid|imei\d?|meid)=([^\s"]+)/gi;

/** Reads the answer to `LINUX_IDENTITY`. */
export function readIdentity(answer: string): LinuxIdentity {
    const all = (key: string): string[] =>
        answer
            .split(/\r?\n/)
            .filter((line) => line.startsWith(`${key}=`))
            .map((line) => line.slice(key.length + 1).trim())
            .filter(Boolean);
    const compatible = (all('compatible')[0] ?? '').split(' ').filter(Boolean);
    const model = all('model')[0] ?? '';
    // A phone is often called what its model is called, and that is in every fact.
    const known = new Set([...NOBODY, ...words([model, ...compatible].join(' ').toLowerCase())]);
    const names = all('name')
        .flatMap((name) => {
            // The full name in `/etc/passwd` ends at its first comma; the rest is empty or a phone number.
            const parts = name.split(',').filter(Boolean);
            return [...parts, ...parts.flatMap(words)];
        })
        .filter((name) => name.length >= 2 && !/^\d{1,3}$/.test(name))
        .filter((name) => !words(name.toLowerCase()).every((word) => known.has(word)));
    const values = [...(all('cmdline')[0] ?? '').matchAll(OWN_VALUE)].map(([, value = '']) => value);
    return {
        root: all('uid')[0] === '0',
        model,
        compatible,
        secrets: [...new Set([...all('secret'), ...values, ...values.map((one) => one.replace(/^0x/i, ''))])]
            // `0` or `unknown` names no phone.
            .filter((value) => value.length >= 5 && /\d/.test(value)),
        names: [...new Set(names)].sort((a, b) => b.length - a.length),
    };
}

const UUID = /\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi;
const IP6 =
    /(?<![\w:.])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6}::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?)(?![\w:])/gi;
/** `(me@my-laptop)`: who built the kernel, and where. */
const BUILDER = /(Linux version \S+ \()[^()\s]+@[^()\s]+(?=\))/g;

const nameOf = (name: string): RegExp =>
    new RegExp(`(?<![\\p{L}\\p{N}])${name.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'giu');

/** Lines of the kernel's log that are not of the kernel: programs write there too, and `audit` tells what people do. */
const FOREIGN = /^(?:<\d+>)?\s*(?:\[[^\]]*\]\s*)*(?:(?!kernel)[\w.@()-]+\[\d+\]: |(?:kernel: )?audit: )/;
/** What the kernel says of a device the person plugged in. */
const PLUGGED = /(\busb [\d.-]+: (?:Product|Manufacturer|SerialNumber): ).*/;

function cleanLog(text: string): string {
    return text
        .split('\n')
        .filter((line) => !FOREIGN.test(line))
        .map((line) => line.replace(PLUGGED, '$1<removed>'))
        .map((line) => {
            // `input: Kim's Mouse as /devices/platform/…/usb1/…`
            const [at, to] = [line.indexOf('input: '), line.lastIndexOf(' as /devices/')];
            return at !== -1 && to > at && /\/usb\d/.test(line.slice(to))
                ? `${line.slice(0, at)}input: <removed>${line.slice(to)}`
                : line;
        })
        .join('\n');
}

/** A USB headset is a sound card with the name of the headset, on two lines. */
const PLUGGED_CARD = /^\s*\d+ \[[^\]]*\]: USB-Audio - .*\n.*\n?/gm;

/** A fact without what names this phone, its people, their computers and their devices. */
export function cleanLinuxFact(file: string, text: string, { secrets, names }: LinuxIdentity): string {
    let clean = text.replace(BUILDER, '$1<removed>').replace(UUID, '<uuid>').replace(IP6, '<ip>');
    if (file === 'kernel-log.txt') clean = cleanLog(clean);
    if (file === 'input.txt') clean = clean.replace(/^(U: Uniq=).+$/gm, '$1');
    if (file === 'sound.txt') clean = clean.replace(PLUGGED_CARD, '');
    for (const name of names) clean = clean.replace(nameOf(name), '<removed>');
    return cleanFact(file, clean, secrets);
}

/** Properties whose bytes name one phone, or are secrets of its start. */
const OWN_PROPERTY = /^(?:serial-number|(?:local-)?(?:mac|bd)-address|kaslr-seed|rng-seed)$/;

/** The device tree without the same. Its bytes keep their places. */
export function cleanLinuxTree(
    bytes: Uint8Array,
    { secrets, names }: LinuxIdentity,
): { readonly bytes: Uint8Array; readonly tree: TreeNode } {
    const clean = maskBytes(bytes, secrets, [UUID, ...names.map(nameOf)]);
    const tree = parseDeviceTree(clean);
    const wipe = ({ properties, children }: TreeNode): void => {
        // The values are views of `clean`.
        for (const [name, value] of properties) if (OWN_PROPERTY.test(name)) value.fill(0x78);
        children.forEach(wipe);
    };
    wipe(tree);
    return { bytes: clean, tree };
}

/** The name of the system, for the description of a capture. */
export function describeRelease(facts: ReadonlyMap<string, string>): string {
    const release = facts.get('os-release.txt') ?? '';
    const name = /^PRETTY_NAME="?([^"\n]*)/m.exec(release)?.[1] ?? /^NAME="?([^"\n]*)/m.exec(release)?.[1];
    const kernel = /Linux version (\S+)/.exec(facts.get('kernel.txt') ?? '')?.[1];
    return [name?.trim(), kernel && `Linux ${kernel}`]
        .filter(Boolean)
        .join(', ')
        .replace(/\p{Cc}/gu, '?');
}

/**
 * The codenames in a model such as `Qualcomm Technologies, Inc. xiaomi apollo`: a name counts only right behind
 * its maker.
 */
function namedInModel(model: string, models: readonly PhoneModel[]): string[] {
    const parts = model.toLowerCase().split(/\s+/).filter(Boolean);
    const found = parts.slice(1).flatMap((name, before) => {
        const maker = parts[before] ?? '';
        const match = matchPhone({ names: [name], manufacturer: maker }, models);
        return match.kind === 'exact' && match.model.vendor.toLowerCase() === maker
            ? [match.model.codename]
            : [];
    });
    return [...new Set(found)];
}

/**
 * The codename of the phone. The first name in its device tree is that of the board, `xiaomi,apollo`;
 * a model counts only when the maker is the same too. The overlay of a Qualcomm bootloader can put the name of its
 * reference board there, `qcom,kona-mtp`; then the model still names the phone. `given` is for a phone the bench cannot place.
 */
export function linuxCodename(
    { compatible, model = '' }: Pick<LinuxIdentity, 'compatible'> & Partial<Pick<LinuxIdentity, 'model'>>,
    models: readonly PhoneModel[],
    given?: string,
): string {
    const board = compatible[0] ?? '';
    const [maker = '', name = ''] = board.split(',');
    const plain = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, '');
    const match = matchPhone({ names: [name], manufacturer: maker }, models);
    const [inModel, ...others] = maker === 'qcom' ? namedInModel(model, models) : [];
    const found =
        match.kind === 'exact' && plain(match.model.vendor) === plain(maker)
            ? match.model.codename
            : others.length === 0
              ? inModel
              : undefined;
    if (given === undefined) {
        if (found !== undefined) return found;
        throw new InstallError(
            fmt(
                _(
                    'the device tree calls this phone "{board}" and its model "{model}", and the bench knows no phone by that name. Name it with --codename.',
                ),
                {
                    board: board.replace(/\p{Cc}/gu, '?') || '-',
                    model: model.replace(/\p{Cc}/gu, '?') || '-',
                },
            ),
        );
    }
    if (!/^\w[\w-]{0,63}$/.test(given)) {
        throw new UsageError(fmt(_('{name} is no codename'), { name: given }));
    }
    const wanted = matchPhone({ names: [given], manufacturer: maker }, models);
    const codename = wanted.kind === 'exact' ? wanted.model.codename : given;
    if (found !== undefined && codename !== found) {
        throw new UsageError(
            fmt(_('the device tree says that this phone is a {found}, not a {given}'), { found, given }),
        );
    }
    return codename;
}
