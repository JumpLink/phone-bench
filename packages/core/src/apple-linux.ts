// The pure half of the Linux bring-up shell on the iPhone: the framebuffer
// parsing, the BGRX-to-RGB rows and the evdev key events.
//
// The shell itself is machine access (a TCP socket, a PNG on disk), so it
// lives in @phone-bench/host. What is here is what can be checked without a
// phone: the exact bytes an input event is, and how the display's geometry
// and scanout region are read out of the text the phone prints.

import { _, fmt } from './i18n.js';
import { AppleDfuError } from './apple-dfu.js';
import { UsageError } from './errors.js';

/** The keys the gpio-keys device has, by name, with their evdev codes. */
export const LINUX_KEYS: Readonly<Record<string, number>> = {
    home: 172,
    power: 116,
    volup: 115,
    voldown: 114,
    ringer: 113,
};

/** The name of the input device the buttons are on. */
export const LINUX_KEY_DEVICE = 'gpio-keys';

/** The framebuffer's sysfs directory on the phone. */
export const LINUX_FB_DIR = '/sys/class/graphics/fb0';

/** How much output one shell command may print. */
export const LINUX_SHELL_MAX_OUTPUT = 4 * 1024 * 1024;

/** The shell port of the bring-up initramfs. */
export const LINUX_SHELL_PORT = 2323;

/** The sources a screenshot can read. */
export type ScreenshotSource = 'auto' | 'fb' | 'scanout';

/** The geometry of the phone's framebuffer. */
export interface FramebufferGeometry {
    readonly width: number;
    readonly height: number;
    readonly bitsPerPixel: number;
}

/**
 * Reads `virtual_size` and `bits_per_pixel` from the framebuffer's sysfs text.
 *
 * The two files are read in one command, so their answers come back as one
 * string: `640,480\n32\n`.
 */
export function parseFramebufferGeometry(output: string): FramebufferGeometry {
    const fields = output.split(/\s+/).filter(Boolean);
    const first = fields[0];
    if (first === undefined || !first.includes(',') || fields.length < 2) {
        throw new AppleDfuError(
            fmt(_('cannot read the framebuffer geometry from {path}: {output}'), {
                path: LINUX_FB_DIR,
                output: output.trim(),
            }),
        );
    }
    const [width, height] = first.split(',').map((value) => Number(value));
    const bitsPerPixel = Number(fields[1]);
    if (!Number.isInteger(width) || !Number.isInteger(height)) {
        throw new AppleDfuError(
            fmt(_('cannot read the framebuffer geometry from {path}: {output}'), {
                path: LINUX_FB_DIR,
                output: output.trim(),
            }),
        );
    }
    return { width: width as number, height: height as number, bitsPerPixel };
}

/** The region a display controller scans out, and the probe that can dump it. */
export interface ScanoutRegion {
    readonly start: number;
    readonly size: number;
    readonly probe: string | null;
}

/**
 * Parses the answer of the scanout query: the `simpledrm` region of
 * /proc/iomem, and the path of an i2c-probe that has the dump command.
 */
export function scanoutSource(output: string): ScanoutRegion | undefined {
    let region: { start: number; size: number } | undefined;
    let probe: string | null = null;
    for (const raw of output.split('\n')) {
        const line = raw.trim();
        if (line.startsWith('probe=')) {
            probe = line.slice('probe='.length);
            continue;
        }
        const [span] = line.split(' : ');
        const [start, end] = (span ?? '').split('-');
        if (end === undefined || region !== undefined) continue;
        const from = Number.parseInt(start ?? '', 16);
        const to = Number.parseInt(end, 16);
        if (Number.isNaN(from) || Number.isNaN(to)) continue;
        region = { start: from, size: to - from + 1 };
    }
    return region === undefined ? undefined : { ...region, probe };
}

/** The shell command that reads the framebuffer as gzipped base64. */
export const LINUX_SCREENSHOT_COMMAND =
    'busybox dd if=/dev/fb0 bs=4096 2>/dev/null | busybox gzip -9 | busybox base64';

/** The shell command that finds the scanout region and a dump-capable probe. */
export const LINUX_SCANOUT_QUERY =
    "busybox grep -m1 -E ' : (simpledrm|simple-framebuffer)$' /proc/iomem; " +
    'for p in /tmp/i2c-probe i2c-probe; do ' +
    "$p 2>&1 | busybox grep -q ' dump ' && echo probe=$p && break; done";

/**
 * What a screenshot reads: the capture command and which source it uses.
 *
 * `auto` takes the scanout buffer when the region is big enough and a probe
 * can dump it, and the framebuffer otherwise. A forced `scanout` without a
 * probe is an error, because there is nothing to read.
 */
export function screenshotPlan(
    source: ScreenshotSource,
    width: number,
    height: number,
    scanoutOutput: string,
): { readonly command: string; readonly used: 'fb' | 'scanout' } {
    const expected = width * height * 4;
    if (source !== 'fb') {
        const found = scanoutSource(scanoutOutput);
        if (found !== undefined && found.probe !== null && found.size >= expected) {
            const start = `0x${found.start.toString(16)}`;
            const size = `0x${expected.toString(16)}`;
            return {
                command: `${found.probe} dump ${start} ${size} | busybox gzip -1 | busybox base64`,
                used: 'scanout',
            };
        }
        if (source === 'scanout') {
            throw new AppleDfuError(
                _(
                    'no scanout buffer to read: needs a simpledrm or simple-framebuffer region ' +
                        'in /proc/iomem and an i2c-probe with the dump command on the phone',
                ),
            );
        }
    }
    return { command: LINUX_SCREENSHOT_COMMAND, used: 'fb' };
}

/**
 * Turns x8r8g8b8 rows (memory order B, G, R, X) into RGB rows.
 *
 * The framebuffer is little endian BGRX, so a pixel is B, G, R and a pad
 * byte; the PNG wants R, G, B.
 */
export function bgrxRows(raw: Uint8Array, width: number, height: number): Uint8Array[] {
    const stride = width * 4;
    const rows: Uint8Array[] = [];
    for (let y = 0; y < height; y++) {
        const row = raw.subarray(y * stride, (y + 1) * stride);
        const out = new Uint8Array(width * 3);
        for (let x = 0; x < width; x++) {
            out[x * 3] = row[x * 4 + 2] as number;
            out[x * 3 + 1] = row[x * 4 + 1] as number;
            out[x * 3 + 2] = row[x * 4] as number;
        }
        rows.push(out);
    }
    return rows;
}

/**
 * One 32-bit `struct input_event` (zero timestamp) as printf octal escapes.
 *
 * The phone is 32-bit ARM, where `struct timeval` is two 32-bit words: the
 * event is 16 bytes, not the 24 of a 64-bit host.
 */
export function inputEventEscape(kind: number, code: number, value: number): string {
    const raw = new Uint8Array(16);
    const view = new DataView(raw.buffer);
    view.setUint16(8, kind, true);
    view.setUint16(10, code, true);
    view.setInt32(12, value, true);
    return Array.from(raw, (byte) => `\\${byte.toString(8).padStart(3, '0')}`).join('');
}

/**
 * The shell command that presses a sequence of keys.
 *
 * The event device is found by the name `gpio-keys` in
 * /proc/bus/input/devices, because its event number changes between boots.
 * There is no `exit`: the shell has to stay alive to print the end marker.
 */
export function linuxKeyCommand(names: readonly string[], holdMs: number): string {
    for (const name of names) {
        if (!(name in LINUX_KEYS)) {
            throw new UsageError(
                fmt(_('unknown key {key}; known: {known}'), {
                    key: name,
                    known: Object.keys(LINUX_KEYS).join(', '),
                }),
            );
        }
    }
    const syn = inputEventEscape(0, 0, 0);
    const find =
        'ev=/dev/input/$(busybox awk \'/Name="' +
        LINUX_KEY_DEVICE +
        '"/{f=1} f && /Handlers/{for(i=1;i<=NF;i++) if($i ~ /^event/) {print $i; exit}}\' ' +
        '/proc/bus/input/devices)';
    const hold = formatSeconds3(holdMs / 1000);
    const presses: string[] = [];
    for (const name of names) {
        const code = LINUX_KEYS[name] as number;
        presses.push(`busybox printf '${inputEventEscape(1, code, 1)}${syn}' > $ev`);
        presses.push(`busybox sleep ${hold}`);
        presses.push(`busybox printf '${inputEventEscape(1, code, 0)}${syn}' > $ev`);
        presses.push('busybox sleep 0.3');
    }
    return `${find}; if [ -c "$ev" ]; then ${presses.join('; ')}; echo $ev; else echo no-key-device; false; fi`;
}

/**
 * A number with three decimals, like Python's `f'{value:.3f}'`.
 *
 * `toFixed` rounds half away from zero where Python rounds half to even;
 * the hold times are whole milliseconds, so the two agree on all of them.
 */
export function formatSeconds3(seconds: number): string {
    return seconds.toFixed(3);
}

/** The first two non-empty lines of a boot identity answer. */
export function bootIdentity(output: string): [string, string] {
    const lines = output
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '');
    return [lines[0] ?? '', lines[1] ?? ''];
}

/**
 * Reads one marked shell session: the output between the markers and the
 * exit status that follows the closing one.
 *
 * The markers are random per call, so a command that prints the marker text
 * itself cannot be mistaken for the end.
 */
export function parseShellSession(
    text: string,
    begin: string,
    end: string,
): { readonly output: string; readonly status: number | null } {
    const normalized = text.replaceAll('\r\n', '\n');
    const last = normalized.lastIndexOf(end);
    const beginAt = normalized.lastIndexOf(begin, last >= 0 ? last : normalized.length);
    let output = beginAt >= 0 && last > beginAt ? normalized.slice(beginAt + begin.length, last) : '';
    if (output.startsWith('\n')) output = output.slice(1);
    const statusText = last >= 0 ? normalized.slice(last + end.length).trim() : '';
    const status = /^\d/.test(statusText) ? Number.parseInt(statusText.split(/\s+/)[0] as string, 10) : null;
    return { output, status };
}
