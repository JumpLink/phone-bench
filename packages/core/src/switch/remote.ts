// What the Switch remote control sends, and what it accepts back: the
// sys-botbase line builders and the JPEG of a screen capture.
//
// WHAT THIS IS. sys-botbase is a sysmodule for Atmosphère that listens on TCP
// port 6000 and takes one line per command. This module is the command
// vocabulary: it turns structured input (button names, steps, points) into
// lines and refuses everything else. It never opens a socket.
//
// WHY THE ALLOWLIST IS SO SHORT. The same server can read and write the
// console's RAM and freeze values. The port has no authentication, so the
// only safe client is one that cannot send `peek`, `poke`, `freeze` or the
// keyboard commands at all.

import { BenchError } from '../errors.js';
import { _, fmt } from '../i18n.js';

/** The failures a person is meant to read. */
export class SwitchRemoteError extends BenchError {}

export const PORT = 6000;
export const CONNECT_TIMEOUT = 5.0;
export const READ_TIMEOUT = 15.0;
// sys-botbase's capture buffer is 0x7D000 bytes; the hex text is twice that.
export const SCREEN_LIMIT = 2 * 0x7d000 + 16;
export const LINE_LIMIT = 256;
export const KEEP_SCREENS = 20;

export const BUTTONS = [
    'A',
    'B',
    'X',
    'Y',
    'RSTICK',
    'LSTICK',
    'L',
    'R',
    'ZL',
    'ZR',
    'PLUS',
    'MINUS',
    'DLEFT',
    'DUP',
    'DRIGHT',
    'DDOWN',
    'HOME',
    'CAPTURE',
] as const;
export const ALIASES: Readonly<Record<string, string>> = {
    DL: 'DLEFT',
    DU: 'DUP',
    DR: 'DRIGHT',
    DD: 'DDOWN',
};

// The only first words a line may start with. Everything else sys-botbase knows
// (peek, poke, pointer*, freeze*, configure, key, ...) is refused. clickSeq is left
// out on purpose: v2.5 hands strtok a lone char without a terminating NUL as its
// delimiter set (commands.c, clickSequence), so whatever follows it on the stack
// also splits tokens, and on the console single buttons such as X were dropped.
// Sequences are sent as one command per step, with the waits kept on the host.
export const ALLOWED_COMMANDS: ReadonlySet<string> = new Set([
    'getVersion',
    'charge',
    'getTitleID',
    'pixelPeek',
    'click',
    'press',
    'release',
    'setStick',
    'touch',
    'touchHold',
    'detachController',
]);
export const LINE_ARGS = /^[A-Za-z0-9 -]*$/;

export const STICK_MIN = -0x8000;
export const STICK_MAX = 0x7fff;
export const TOUCH_X = 1280;
export const TOUCH_Y = 720;
export const MAX_TOUCH_POINTS = 16;
export const MAX_STEPS = 64;
export const MAX_WAIT_MS = 60_000;
export const MIN_HOLD_MS = 15;
export const MAX_HOLD_MS = 30_000;
const LABEL = /^(?!-)[A-Za-z0-9-]{1,63}(?<!-)$/;

/** A host name or address, as the console's address is passed once and remembered. */
export function validateHost(host: unknown): string {
    const text = String(host ?? '').trim();
    if (text === '' || text.length > 253) {
        throw new SwitchRemoteError(_('host must be an IPv4 or IPv6 address or a host name'));
    }
    if (isIpAddress(text)) return text;
    const labels = text.replace(/\.$/, '').split('.');
    if (!labels.every((label) => LABEL.test(label)) || /^\d+$/.test(labels[labels.length - 1] ?? '')) {
        throw new SwitchRemoteError(fmt(_('not an IP address or host name: {host}'), { host: text }));
    }
    return text;
}

/** Whether the text is an IPv4 or IPv6 address (no name resolution). */
function isIpAddress(text: string): boolean {
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) {
        return isIpv4(text);
    }
    return isIpv6(text);
}

function isIpv4(text: string): boolean {
    return text.split('.').every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

/** The exact IPv6 grammar, including `::` and an embedded IPv4 address. */
function isIpv6(text: string): boolean {
    if (!/^[0-9a-fA-F:.]+$/.test(text)) return false;
    const halves = text.split('::');
    if (halves.length > 2) return false;
    const groupsOf = (part: string | undefined): string[] =>
        part === undefined || part === '' ? [] : part.split(':');
    const groups = [...groupsOf(halves[0]), ...(halves.length === 2 ? groupsOf(halves[1]) : [])];
    let units = groups.length;
    for (const [index, group] of groups.entries()) {
        const last = index === groups.length - 1;
        if (last && group.includes('.')) {
            if (!isIpv4(group)) return false;
            units += 1; // an embedded IPv4 address is two 16-bit units
        } else if (!/^[0-9a-fA-F]{1,4}$/.test(group)) {
            return false;
        }
    }
    return halves.length === 2 ? units <= 7 : units === 8;
}

function integer(value: unknown, name: string, low: number, high: number): number {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
        throw new SwitchRemoteError(fmt(_('{name} must be an integer'), { name }));
    }
    if (!(low <= value && value <= high)) {
        throw new SwitchRemoteError(
            fmt(_('{name} {value} is outside {low}..{high}'), { name, value, low, high }),
        );
    }
    return value;
}

/** The canonical (long) name of a button, case-insensitive; DL DU DR DD are accepted. */
export function button(value: unknown): string {
    const upper = String(value).trim().toUpperCase();
    const name = ALIASES[upper] ?? upper;
    if (!(BUTTONS as readonly string[]).includes(name)) {
        throw new SwitchRemoteError(
            fmt(_('unknown button {button}: use one of {buttons}'), {
                button: String(value),
                buttons: BUTTONS.join(', '),
            }),
        );
    }
    return name;
}

function list(value: unknown, name: string, limit: number): unknown[] {
    if (!Array.isArray(value) || value.length === 0) {
        throw new SwitchRemoteError(fmt(_('{name} must be a non-empty list'), { name }));
    }
    if (value.length > limit) {
        throw new SwitchRemoteError(fmt(_('{name} has more than {limit} entries'), { name, limit }));
    }
    return value;
}

export function stickLine(side: unknown, x: unknown, y: unknown): string {
    const name = String(side).toUpperCase();
    if (name !== 'LEFT' && name !== 'RIGHT') {
        throw new SwitchRemoteError(
            fmt(_('stick must be LEFT or RIGHT, not {side}'), { side: String(side) }),
        );
    }
    return `setStick ${name} ${integer(x, 'x', STICK_MIN, STICK_MAX)} ${integer(y, 'y', STICK_MIN, STICK_MAX)}`;
}

// A step is a command line (string) or a pause in milliseconds the host waits (number).

function wait(value: unknown): number {
    return integer(value, 'wait_ms', 0, MAX_WAIT_MS);
}

function checked(steps: (string | number)[]): (string | number)[] {
    const total = steps.reduce<number>((sum, step) => (typeof step === 'number' ? sum + step : sum), 0);
    if (total > MAX_WAIT_MS) {
        throw new SwitchRemoteError(
            fmt(_('the waits add up to more than {limit} ms'), { limit: MAX_WAIT_MS }),
        );
    }
    return steps;
}

export function sequenceStep(step: unknown): string | number {
    if (step === null || typeof step !== 'object' || Array.isArray(step)) {
        throw new SwitchRemoteError(_('a sequence step must be an object'));
    }
    const record = step as Record<string, unknown>;
    const keys = Object.keys(record).sort().join(',');
    if (keys === 'button') return `click ${button(record.button)}`;
    if (keys === 'press') return `press ${button(record.press)}`;
    if (keys === 'release') return `release ${button(record.release)}`;
    if (keys === 'wait_ms') return wait(record.wait_ms);
    if (keys === 'stick,x,y') return stickLine(record.stick, record.x, record.y);
    throw new SwitchRemoteError(
        _('a step has exactly one of button, press, release, wait_ms, or stick with x and y'),
    );
}

export function sequenceSteps(steps: unknown): (string | number)[] {
    return checked(list(steps, 'sequence', MAX_STEPS).map((step) => sequenceStep(step)));
}

export function clickSteps(buttons: unknown, waitMs: unknown = 0): (string | number)[] {
    const pause = wait(waitMs ? waitMs : 0);
    const steps: (string | number)[] = [];
    for (const name of list(buttons, 'click', MAX_STEPS)) {
        if (steps.length > 0 && pause !== 0) steps.push(pause);
        steps.push(`click ${button(name)}`);
    }
    return checked(steps);
}

function point(value: unknown): [number, number] {
    if (!Array.isArray(value) || value.length !== 2) {
        throw new SwitchRemoteError(_('a touch point is [x, y]'));
    }
    return [integer(value[0], 'x', 0, TOUCH_X), integer(value[1], 'y', 0, TOUCH_Y)];
}

export function touchLine(points: unknown): string {
    const parsed = list(points, 'touch', MAX_TOUCH_POINTS).map((entry) => point(entry));
    return `touch ${parsed.map(([x, y]) => `${x} ${y}`).join(' ')}`;
}

export function holdLine(x: unknown, y: unknown, ms: unknown): string {
    return (
        `touchHold ${integer(x, 'x', 0, TOUCH_X)} ${integer(y, 'y', 0, TOUCH_Y)} ` +
        `${integer(ms, 'ms', MIN_HOLD_MS, MAX_HOLD_MS)}`
    );
}

export const DETACH_LINE = 'detachController';

/** The steps of a switch_input call: exactly one of click, sequence, touch, hold, detach. */
export function inputSteps(args: Record<string, unknown>): (string | number)[] {
    const kinds = ['click', 'sequence', 'touch', 'hold', 'detach'].filter(
        (key) => args[key] !== null && args[key] !== undefined && args[key] !== false,
    );
    if (kinds.length !== 1) {
        throw new SwitchRemoteError(_('give exactly one of click, sequence, touch, hold, detach'));
    }
    const kind = kinds[0] as string;
    if (kind === 'click') return clickSteps(args.click, args.wait_ms ?? 0);
    if (args.wait_ms) {
        throw new SwitchRemoteError(_('wait_ms goes with click only; a sequence has wait_ms steps'));
    }
    if (kind === 'sequence') return sequenceSteps(args.sequence);
    if (kind === 'touch') return [touchLine(args.touch)];
    if (kind === 'hold') {
        const hold = args.hold;
        if (
            hold === null ||
            typeof hold !== 'object' ||
            Array.isArray(hold) ||
            Object.keys(hold).sort().join(',') !== 'ms,x,y'
        ) {
            throw new SwitchRemoteError(_('hold is {x, y, ms}'));
        }
        const record = hold as Record<string, unknown>;
        return [holdLine(record.x, record.y, record.ms)];
    }
    if (args.detach !== true) throw new SwitchRemoteError(_('detach must be true'));
    return [DETACH_LINE];
}

/** The JPEG in a pixelPeek answer; refuses anything that is not a whole one. */
export function decodeScreen(text: string): Uint8Array {
    if (text === '') {
        throw new SwitchRemoteError(
            _(
                'screen capture failed on the console: it answered with nothing ' +
                    '(Atmosphère may lack the debug flag capssc needs, or the screen is protected)',
            ),
        );
    }
    // Python's bytes.fromhex ignores ASCII whitespace between the pairs.
    const compact = text.replace(/[\t\n\r ]/g, '');
    if (!/^[0-9a-fA-F]*$/.test(compact) || compact.length % 2 !== 0) {
        throw new SwitchRemoteError(
            fmt(_('screen capture failed on the console: not a hex JPEG ({answer})'), {
                answer: JSON.stringify(text.slice(0, 60)),
            }),
        );
    }
    const data = Uint8Array.from(compact.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
    if (!(data[0] === 0xff && data[1] === 0xd8)) {
        throw new SwitchRemoteError(_('screen capture failed on the console: the answer is not a JPEG'));
    }
    let end = -1;
    for (let index = data.length - 2; index >= 0; index -= 1) {
        if (data[index] === 0xff && data[index + 1] === 0xd9) {
            end = index;
            break;
        }
    }
    if (end < 0) {
        throw new SwitchRemoteError(_('screen capture failed on the console: the JPEG is cut off'));
    }
    return data.slice(0, end + 2);
}

/** Width and height from the first start-of-frame marker, or undefined. */
export function jpegSize(data: Uint8Array): [number, number] | undefined {
    let pos = 2;
    while (pos + 4 <= data.length) {
        if (data[pos] !== 0xff) return undefined;
        const marker = data[pos + 1] as number;
        if (marker === 0xff) {
            pos += 1;
            continue;
        }
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            if (pos + 9 > data.length) return undefined;
            const height = ((data[pos + 5] as number) << 8) | (data[pos + 6] as number);
            const width = ((data[pos + 7] as number) << 8) | (data[pos + 8] as number);
            return [width, height];
        }
        pos += 2 + (((data[pos + 2] as number) << 8) | (data[pos + 3] as number));
    }
    return undefined;
}
