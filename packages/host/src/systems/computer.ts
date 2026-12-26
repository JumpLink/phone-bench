// The computer the bench runs on. It can be a phone itself: then it has a small
// battery that also feeds the other phone, it falls asleep by itself, and its
// USB-C port may have taken the role of the accessory.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { _, fmt } from '@phone-bench/core';

import type { SystemsContext } from './seams.js';

/** Below this an install does not start on battery. */
const LOW_PERCENT = 20;

export interface ComputerState {
    /** Why no install can start on this computer now. */
    readonly problem?: string;
    /** What may be wrong with the cable when no phone shows up. */
    readonly cable?: string;
}

const entries = (path: string): string[] => (existsSync(path) ? readdirSync(path).sort() : []);

function read(...path: readonly string[]): string {
    try {
        return readFileSync(join(...path), 'utf8').trim();
    } catch {
        return ''; // not every driver has every file, and a port can go away
    }
}

/** The charge when the computer lives on it. A mouse has a battery too, with the scope `Device`. */
export function drainingPercent(classRoot: string): number | undefined {
    const root = join(classRoot, 'power_supply');
    const batteries = entries(root).filter(
        (name) => read(root, name, 'type') === 'Battery' && read(root, name, 'scope') !== 'Device',
    );
    if (!batteries.some((name) => read(root, name, 'status') === 'Discharging')) return undefined;
    const charges = batteries
        .map((name) => read(root, name, 'capacity'))
        .filter((text) => /^\d+$/.test(text))
        .map(Number);
    return charges.length === 0 ? undefined : Math.max(...charges);
}

/** Whether something is on a USB-C port on which this computer is the accessory: `host [device]`. */
function isAccessory(classRoot: string): boolean {
    const root = join(classRoot, 'typec');
    return entries(root).some(
        (name) =>
            /^port\d+$/.test(name) &&
            existsSync(join(root, `${name}-partner`)) &&
            read(root, name, 'data_role').includes('[device]'),
    );
}

export function readComputer(classRoot: string): ComputerState {
    const percent = drainingPercent(classRoot);
    return {
        ...(percent !== undefined &&
            percent < LOW_PERCENT && {
                problem: fmt(_('the battery of this computer is at {percent} %; connect it to power first'), {
                    percent,
                }),
            }),
        ...(isAccessory(classRoot) && {
            cable: _(
                'A cable is connected, but the other device leads the connection. If it is a phone, unlock it and set USB to “controlled by: connected device”, or pull the cable and connect it again.',
            ),
        }),
    };
}

/**
 * Keeps the computer awake while `work` runs, as far as it lets the bench: a
 * computer without systemd, or one that wants a password for it, still installs.
 */
export async function keepAwake<T>(
    { hold }: Pick<SystemsContext, 'hold'>,
    why: string,
    work: () => Promise<T>,
): Promise<T> {
    let held: ReturnType<typeof hold> | undefined;
    try {
        held = hold([
            'systemd-inhibit',
            '--no-ask-password',
            '--what=sleep:idle',
            '--who=phone-bench',
            `--why=${why}`,
            '--mode=block',
            'sh',
            '-c',
            'echo held; cat > /dev/null',
        ]);
    } catch {
        // There is no systemd-inhibit.
    }
    try {
        return await work();
    } finally {
        held?.release();
    }
}
