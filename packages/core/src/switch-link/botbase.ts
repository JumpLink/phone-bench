// sys-botbase's command lines.
//
// sys-botbase (https://github.com/olliz0r/sys-botbase, GPL-3.0, v2.5) is a
// sysmodule for Atmosphère that listens on TCP port 6000 of the console, on
// every interface and without authentication. The client sends one line per
// command, words separated by spaces and ended by "\r\n"; most commands print
// nothing, the ones that answer print one line ending in "\n".
//
// THE SAME SERVER CAN READ AND WRITE THE CONSOLE'S RAM. None of that is wired
// up here. The caller hands over structured input (button names, steps,
// points), never a command line, and `requireAllowedLine` lets a line pass only
// if its first word is on a short allowlist, so there is no path that sends
// `peek`, `poke`, `freeze` or the keyboard commands.

import { _, fmt } from '../i18n.js';
import { SwitchRemoteError } from './errors.js';

export const BOTBASE_PORT = 6000;

export const BUTTONS: readonly string[] =
    'A B X Y RSTICK LSTICK L R ZL ZR PLUS MINUS DLEFT DUP DRIGHT DDOWN HOME CAPTURE'.split(' ');
const ALIASES: Readonly<Record<string, string>> = { DL: 'DLEFT', DU: 'DUP', DR: 'DRIGHT', DD: 'DDOWN' };

/**
 * The only first words a line may start with. Everything else sys-botbase knows
 * (peek, poke, pointer*, freeze*, configure, key, ...) is refused. clickSeq is
 * left out on purpose: v2.5 hands strtok a lone char without a terminating NUL
 * as its delimiter set (commands.c, clickSequence), so whatever follows it on
 * the stack also splits tokens, and on the console single buttons such as X were
 * dropped. Sequences are sent as one command per step, with the waits kept on
 * the host.
 */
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
const LINE = /^[A-Za-z0-9 -]*$/;

const STICK_MIN = -0x8000;
const STICK_MAX = 0x7fff;
const TOUCH_WIDTH = 1280;
const TOUCH_HEIGHT = 720;
export const MAX_TOUCH_POINTS = 16;
const MAX_STEPS = 64;
export const MAX_WAIT_MS = 60_000;
const MIN_HOLD_MS = 15;
export const MAX_HOLD_MS = 30_000;

/** Refuses every line that is not plain input or a screenshot. */
export function requireAllowedLine(line: string): void {
    const word = line.split(' ', 1)[0] as string;
    if (!ALLOWED_COMMANDS.has(word) || !LINE.test(line)) {
        throw new SwitchRemoteError(
            fmt(_('refusing the command {command}: only input and screenshot are allowed'), {
                command: JSON.stringify(word),
            }),
        );
    }
}

function integer(value: unknown, name: string, low: number, high: number): number {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
        throw new SwitchRemoteError(fmt(_('{name} must be an integer'), { name }));
    }
    if (value < low || value > high) {
        throw new SwitchRemoteError(
            fmt(_('{name} {value} is outside {low}..{high}'), { name, value, low, high }),
        );
    }
    return value;
}

function list(value: unknown, name: string, limit: number): readonly unknown[] {
    if (!Array.isArray(value) || value.length === 0) {
        throw new SwitchRemoteError(fmt(_('{name} must be a non-empty list'), { name }));
    }
    if (value.length > limit) {
        throw new SwitchRemoteError(fmt(_('{name} has more than {limit} entries'), { name, limit }));
    }
    return value;
}

/** The canonical (long) name of a button, case-insensitive; DL DU DR DD are accepted. */
function button(value: unknown): string {
    const name = String(value).trim().toUpperCase();
    const canonical = Object.hasOwn(ALIASES, name) ? (ALIASES[name] as string) : name;
    if (!BUTTONS.includes(canonical)) {
        throw new SwitchRemoteError(
            fmt(_('unknown button {button}: use one of {buttons}'), {
                button: JSON.stringify(String(value)),
                buttons: BUTTONS.join(', '),
            }),
        );
    }
    return canonical;
}

/** A command line, or a pause in milliseconds that the host waits. */
export type InputStep = string | number;

function stickLine(side: unknown, x: unknown, y: unknown): string {
    const name = String(side).toUpperCase();
    if (name !== 'LEFT' && name !== 'RIGHT') {
        throw new SwitchRemoteError(
            fmt(_('stick must be LEFT or RIGHT, not {side}'), { side: JSON.stringify(String(side)) }),
        );
    }
    return `setStick ${name} ${integer(x, 'x', STICK_MIN, STICK_MAX)} ${integer(y, 'y', STICK_MIN, STICK_MAX)}`;
}

const wait = (value: unknown): number => integer(value, 'wait_ms', 0, MAX_WAIT_MS);

function withinWaitLimit(steps: InputStep[]): InputStep[] {
    const total = steps.reduce<number>((sum, step) => sum + (typeof step === 'number' ? step : 0), 0);
    if (total > MAX_WAIT_MS) {
        throw new SwitchRemoteError(
            fmt(_('the waits add up to more than {limit} ms'), { limit: MAX_WAIT_MS }),
        );
    }
    return steps;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

function sequenceStep(step: unknown): InputStep {
    if (!isObject(step)) throw new SwitchRemoteError(_('a sequence step must be an object'));
    switch (Object.keys(step).sort().join(' ')) {
        case 'button':
            return `click ${button(step.button)}`;
        case 'press':
            return `press ${button(step.press)}`;
        case 'release':
            return `release ${button(step.release)}`;
        case 'wait_ms':
            return wait(step.wait_ms);
        case 'stick x y':
            return stickLine(step.stick, step.x, step.y);
        default:
            throw new SwitchRemoteError(
                _('a step has exactly one of button, press, release, wait_ms, or stick with x and y'),
            );
    }
}

function clickSteps(buttons: unknown, waitMs: unknown): InputStep[] {
    const pause = wait(waitMs);
    const steps = list(buttons, 'click', MAX_STEPS).flatMap<InputStep>((name, index) => {
        const line = `click ${button(name)}`;
        return index > 0 && pause > 0 ? [pause, line] : [line];
    });
    return withinWaitLimit(steps);
}

function touchLine(points: unknown): string {
    const words = list(points, 'touch', MAX_TOUCH_POINTS).map((point) => {
        if (!Array.isArray(point) || point.length !== 2) {
            throw new SwitchRemoteError(_('a touch point is [x, y]'));
        }
        return `${integer(point[0], 'x', 0, TOUCH_WIDTH)} ${integer(point[1], 'y', 0, TOUCH_HEIGHT)}`;
    });
    return `touch ${words.join(' ')}`;
}

function holdLine(hold: unknown): string {
    if (!isObject(hold) || Object.keys(hold).sort().join(' ') !== 'ms x y') {
        throw new SwitchRemoteError(_('hold is {x, y, ms}'));
    }
    const x = integer(hold.x, 'x', 0, TOUCH_WIDTH);
    const y = integer(hold.y, 'y', 0, TOUCH_HEIGHT);
    return `touchHold ${x} ${y} ${integer(hold.ms, 'ms', MIN_HOLD_MS, MAX_HOLD_MS)}`;
}

const KINDS = ['click', 'sequence', 'touch', 'hold', 'detach'] as const;

/** The steps of one input call: exactly one of click, sequence, touch, hold, detach. */
export function inputSteps(args: Readonly<Record<string, unknown>>): InputStep[] {
    const given = KINDS.filter((kind) => ![undefined, null, false].includes(args[kind] as null));
    const [kind] = given;
    if (kind === undefined || given.length !== 1) {
        throw new SwitchRemoteError(_('give exactly one of click, sequence, touch, hold, detach'));
    }
    if (kind === 'click') return clickSteps(args.click, args.wait_ms || 0);
    if (args.wait_ms) {
        throw new SwitchRemoteError(_('wait_ms goes with click only; a sequence has wait_ms steps'));
    }
    if (kind === 'sequence') {
        return withinWaitLimit(list(args.sequence, 'sequence', MAX_STEPS).map(sequenceStep));
    }
    if (kind === 'touch') return [touchLine(args.touch)];
    if (kind === 'hold') return [holdLine(args.hold)];
    if (args.detach !== true) throw new SwitchRemoteError(_('detach must be true'));
    return ['detachController'];
}
