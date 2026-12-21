// Restarting the M7 and following its USB state.

import { M7Error, _, crashLines, fmt } from '@phone-bench/core';
import type { M7UsbState } from '@phone-bench/core';

import { M7_LEASE_ID, realM7Bench, requireTty } from './bench.js';
import type { M7Bench } from './bench.js';
import { openConsole } from './console.js';
import { fastbootOnM7 } from './fastboot.js';

export const M7_RESTARTS = ['crash', 'bootloader', 'fastboot_reboot'] as const;
export type M7Restart = (typeof M7_RESTARTS)[number];

type State = M7UsbState['state'];

/** The states the phone went through until one of the wanted ones held; `reached` is null after a timeout. */
export interface StateWait {
    readonly reached: State | null;
    readonly after_s: number;
    readonly changes: readonly { readonly at_s: number; readonly state: State }[];
    readonly now: M7UsbState;
}

/** Follows the USB state until one of `wanted` holds; returns every change seen. */
export async function waitForState(
    wanted: readonly State[],
    timeoutSeconds: number,
    { usbState, now, sleep }: Pick<M7Bench, 'usbState' | 'now' | 'sleep'>,
): Promise<StateWait> {
    const start = now();
    const changes: { at_s: number; state: State }[] = [];
    for (;;) {
        const current = usbState();
        const elapsed = Math.round((now() - start) * 10) / 10;
        if (changes.at(-1)?.state !== current.state) changes.push({ at_s: elapsed, state: current.state });
        const reached = wanted.includes(current.state);
        if (reached || elapsed >= timeoutSeconds) {
            return { reached: reached ? current.state : null, after_s: elapsed, changes, now: current };
        }
        await sleep(1);
    }
}

async function crash(how: 'crash' | 'bootloader', bench: M7Bench): Promise<void> {
    const tty = await openConsole(requireTty(bench), bench);
    try {
        for (const [line, pause] of crashLines(how)) {
            await tty.write(line);
            await bench.sleep(pause);
        }
    } finally {
        tty.close();
    }
    const gone = await waitForState(['absent', 'fastboot', 'qdl'], 30, bench);
    if (gone.reached === null) {
        throw new M7Error(_('the phone did not go down after the SysRq crash'));
    }
}

/**
 * Restarts the phone and follows its USB state until Linux shows up again.
 *
 * - `crash`: SysRq crash from Linux; panic=5 restarts into Linux (~14 s).
 * - `bootloader`: the same crash with HBOOT's bootloader reason set first; ends
 *   in fastboot without a key press (~90 s).
 * - `fastboot_reboot`: `fastboot reboot` from HBOOT; on this bootloader it has
 *   ended in Linux, HBOOT and QDL, so the result says which.
 */
export async function m7Restart(
    how: M7Restart,
    waitSeconds = 120,
    bench: M7Bench = realM7Bench,
): Promise<StateWait & { how: M7Restart }> {
    if (!M7_RESTARTS.includes(how)) throw new M7Error(fmt(_('unknown restart {how}'), { how }));
    return bench.lease(M7_LEASE_ID, `phone-bench m7 restart ${how}`, async () => {
        const ends: State[] = ['linux', 'qdl'];
        if (how === 'fastboot_reboot') {
            fastbootOnM7(['reboot'], 30_000, bench);
            await waitForState(['absent', 'qdl'], 20, bench);
        } else {
            await crash(how, bench);
            if (how === 'bootloader') ends.push('fastboot');
        }
        return { ...(await waitForState(ends, waitSeconds, bench)), how };
    });
}
