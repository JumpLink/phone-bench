// What somebody needs who brings another system to a phone: its drivers and firmware
// as images, and what the running kernel says about the hardware.
//
// The lists say what the bench reads. Everything here is read only, and none of it
// belongs to the person: no user data, no keys, no memory dumps.

import { cleanText } from '../systems/report.js';

/** What an image is good for. */
export type ImageKind = 'start' | 'drivers' | 'firmware';

const IMAGES: readonly (readonly [ImageKind, RegExp])[] = [
    // The kernel, its device trees and the signatures over them.
    [
        'start',
        /^(boot|init_boot|vendor_boot|vendor_kernel_boot|recovery|dtbo?|vbmeta(_\w+)?|kernel|ramdisk)$/,
    ],
    // The part of Android that knows the hardware: drivers, their settings, firmware for chips.
    ['drivers', /^(vendor|odm|vendor_dlkm|odm_dlkm|system_dlkm)$/],
    // Qualcomm: modem, audio and Bluetooth, then what runs before and below the kernel.
    ['firmware', /^(modem|bluetooth|dsp|mdm_?oem|non-hlos)$/i],
    [
        'firmware',
        /^(abl|xbl(_config)?(_\d)?|tz|hyp|aop(_config)?|devcfg|qupfw|cmnlib(64)?|keymaster|uefi(secapp)?|featenabler|imagefv|multiimgoem|multiimgqti|shrm|cpucp(_dtb)?|pvmfw)$/,
    ],
    // MediaTek.
    [
        'firmware',
        /^(md1img|md1dsp|lk2?|tee[12]?|scp[12]?|sspm(_[12])?|spmfw|mcupm(_[12])?|dpm(_[12])?|gz[12]?|cam_vpu[123]|audio_dsp|pi_img|gpueb|apusys|ccu|vcp|mcf_ota)$/,
    ],
    // Samsung and Google Tensor.
    ['firmware', /^(radio|cm|dqmdbg|bl[123]1?|pbl|tzsw|gsa|ldfw|gcf|ect|gsa_bl1)$/],
];

/** The slot at the end of a name such as `boot_b`. */
const SLOT = /_([ab])$/;

/** What this partition is captured for. `slot` is the one the phone runs from. */
export function imageKind(partition: string, slot?: string): ImageKind | undefined {
    const own = SLOT.exec(partition)?.[1];
    if (own !== undefined && slot !== undefined && own !== slot) return undefined;
    const name = partition.replace(SLOT, '').toLowerCase();
    return IMAGES.find(([, pattern]) => pattern.test(name))?.[0];
}

/** One question to the running system; its answer is one file. */
export interface Fact {
    readonly file: string;
    /** Goes through `su -c '…'`, so it holds no single quote. */
    readonly command: string;
}

const BUSES = ['i2c', 'spi', 'soundwire', 'slimbus', 'sdio', 'i3c'];
const each = (paths: string, line: string): string =>
    `for d in ${paths}; do [ -e $d ] || continue; ${line}; done`;

export const BINARY_FACTS: readonly Fact[] = [
    { file: 'device-tree.dtb', command: 'cat /sys/firmware/fdt' },
    { file: 'kernel-config.gz', command: 'cat /proc/config.gz' },
];

export const TEXT_FACTS: readonly Fact[] = [
    { file: 'properties.txt', command: 'getprop' },
    { file: 'kernel.txt', command: 'cat /proc/version /proc/cmdline' },
    { file: 'kernel-log.txt', command: 'dmesg' },
    { file: 'modules.txt', command: 'cat /proc/modules' },
    { file: 'interrupts.txt', command: 'cat /proc/interrupts' },
    { file: 'memory-map.txt', command: 'cat /proc/iomem' },
    { file: 'partitions.txt', command: 'cat /proc/partitions; ls -l /dev/block/by-name/ /dev/block/mapper/' },
    { file: 'mounts.txt', command: 'cat /proc/mounts' },
    {
        // A chip with a driver is really in the phone; one without is often another variant.
        file: 'chips.txt',
        command: each(
            BUSES.map((bus) => `/sys/bus/${bus}/devices/*`).join(' '),
            'echo "$d|$(cat $d/name $d/modalias 2>/dev/null | head -n 1)|$(readlink $d/driver | sed "s,.*/,,")|$(tr "\\0" " " 2>/dev/null < $d/of_node/compatible)"',
        ),
    },
    { file: 'platform-drivers.txt', command: 'ls -l /sys/bus/platform/drivers/*/' },
    { file: 'input.txt', command: 'cat /proc/bus/input/devices' },
    { file: 'sound.txt', command: 'cat /proc/asound/cards /proc/asound/pcm' },
    {
        file: 'display.txt',
        command: each('/sys/class/drm/card*-*', 'echo "== $d"; cat $d/status $d/modes'),
    },
    { file: 'lights.txt', command: 'ls /sys/class/leds /sys/class/backlight' },
    {
        file: 'thermal.txt',
        command: each(
            '/sys/class/thermal/thermal_zone*',
            'echo "$d|$(cat $d/type)|$(cat $d/temp 2>/dev/null)"',
        ),
    },
    {
        file: 'power.txt',
        command: each('/sys/class/power_supply/*', 'echo "== $d"; cat $d/uevent'),
    },
    {
        file: 'regulators.txt',
        command: each(
            '/sys/class/regulator/*',
            'echo "$d|$(cat $d/name)|$(cat $d/microvolts 2>/dev/null)|$(cat $d/state 2>/dev/null)"',
        ),
    },
    // What follows in both answers names the apps of the person.
    { file: 'sensors.txt', command: 'dumpsys sensorservice | sed "/^Fusion States/,\\$d"' },
    {
        file: 'cameras.txt',
        command: 'dumpsys media.camera | sed "/^Active Camera Clients/,/^== Camera device 0 dynamic/d"',
    },
];

/** Where the drivers lie as files, for a phone that lets nobody read its partitions. */
export const DRIVER_DIRECTORIES: readonly string[] = ['vendor', 'odm', 'vendor_dlkm', 'odm_dlkm'];

/** Values that name one phone and have a name of their own: in the kernel's command line and in `getprop`. */
const NAMED_WORDS =
    '\\b(?:[\\w.]+[._])?(?:serial(?:no|number)?|cpuid|chipid|cert|imei\\d?|meid|(?:wifi|bt|wlan)_?mac(?:addr)?|uid)';
const NAMED = new RegExp(`(${NAMED_WORDS})=\\S+`, 'gi');
const NAMED_BYTES = new RegExp(`(${NAMED_WORDS}=)([^\\s\\0]+)`, 'gi');
const NAMED_PROPERTY = new RegExp(`^(\\[${NAMED_WORDS}\\]: )\\[.+\\]`, 'gim');

/** A headset or a keyboard of the person can carry their name. The kernel logs it when it connects. */
const PAIRED: readonly (readonly [RegExp, string])[] = [
    [/\binput: .* as (\/devices\/virtual\/misc\/uhid)/g, 'input: <removed> as $1'],
    [/\binput: .*\(AVRCP\) as /g, 'input: <removed> as '],
    [/\b(HID v\S+ [\w ]+)\[.*\]/g, '$1[<removed>]'],
];

/** The blocks of an answer whose devices belong to the phone: no Bluetooth, no USB, no battery of a mouse. */
const OWN_BLOCKS: Readonly<Record<string, readonly [RegExp, RegExp]>> = {
    'input.txt': [/\r?\n\r?\n/, /^I: Bus=000[35]|\/misc\/uhid\/|\(AVRCP\)/m],
    'power.txt': [/\r?\n(?=== )/, /^POWER_SUPPLY_SCOPE=Device/m],
};

/** A fact without what names this one phone, and without the devices of the person around it. */
export function cleanFact(file: string, text: string, secrets: readonly string[]): string {
    const blocks = OWN_BLOCKS[file];
    let clean = text;
    if (blocks !== undefined) {
        const [end, foreign] = blocks;
        clean = clean
            .split(end)
            .filter((block) => !foreign.test(block))
            .join(file === 'input.txt' ? '\n\n' : '\n');
    }
    clean = clean.replace(NAMED_PROPERTY, '$1[<removed>]').replace(NAMED, '$1=<removed>');
    for (const [pattern, name] of PAIRED) clean = clean.replace(pattern, name);
    return cleanText(clean, secrets);
}

/** The same for a file of bytes, such as a device tree: every byte keeps its place. */
export function maskBytes(bytes: Uint8Array, secrets: readonly string[]): Uint8Array {
    let text = Array.from({ length: Math.ceil(bytes.length / 8192) }, (_none, at) =>
        String.fromCharCode(...bytes.subarray(at * 8192, (at + 1) * 8192)),
    ).join('');
    for (const secret of secrets) {
        if (secret.length >= 4) text = text.split(secret).join('x'.repeat(secret.length));
    }
    text = text.replace(NAMED_BYTES, (_all, name: string, value: string) => name + 'x'.repeat(value.length));
    return Uint8Array.from(text, (letter) => letter.charCodeAt(0));
}

export interface CapturedImage {
    readonly partition: string;
    readonly kind: ImageKind;
    readonly bytes: number;
    readonly sha256: string;
}

/** The description of a capture. It names a model and no single phone. */
export interface PhoneCapture {
    readonly codename: string;
    /** The version of the system the phone ran. */
    readonly system: string;
    /** The fingerprint of the drivers. A free system often keeps the one of the maker's. */
    readonly drivers: string;
    readonly createdAt: string;
    /** Without root there are no images, and fewer facts. */
    readonly root: boolean;
    readonly images: readonly CapturedImage[];
    /** The readable driver files as one tar, in place of the images. */
    readonly files?: { readonly name: string; readonly bytes: number; readonly sha256: string };
    readonly facts: readonly string[];
    readonly missing: readonly { readonly name: string; readonly error: string }[];
}
