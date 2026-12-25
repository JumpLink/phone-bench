// One run through a key combination: which step it is, and whether it worked.
//
// Pure: the caller passes the USB bus and the time. The outcome comes from the
// bus, never from the person saying "done", because a black screen looks the
// same in DFU, in EDL and switched off.

import { usbMode } from './modes.js';
import type { ModeId, UsbIds } from './modes.js';
import type { Combo, GuideStep } from './profiles.js';

/** A device on the bus. `key` changes with every plug, e.g. port and device number. */
export interface BusEntry extends UsbIds {
    readonly key: string;
    /** It speaks fastboot. Many makers have an id of their own for that. */
    readonly fastboot?: boolean;
}

export type GuideState =
    /** The person follows the steps. */
    | {
          readonly kind: 'step';
          readonly index: number;
          readonly step: GuideStep;
          readonly secondsLeft?: number;
      }
    /** The steps are over, the bus has not answered yet. */
    | { readonly kind: 'waiting' }
    | { readonly kind: 'done'; readonly mode?: ModeId }
    | { readonly kind: 'trapped'; readonly mode: ModeId; readonly hint: string }
    | { readonly kind: 'missed' };

/** How long the bus gets to answer after the last step. */
export const ANSWER_MS = 20_000;

export class GuideRun {
    readonly combo: Combo;
    /** What was attached before the first step: it proves nothing. */
    private readonly before: ReadonlySet<string>;
    private index = 0;
    private stepStart: number;
    private final: GuideState | undefined;

    constructor(combo: Combo, bus: readonly BusEntry[], now: number) {
        this.combo = combo;
        this.before = new Set(bus.map((entry) => entry.key));
        this.stepStart = now;
    }

    /** Moves on by hand, for a step that waits for the person. */
    next(now: number): void {
        const step = this.combo.steps[this.index];
        if (step === undefined || step.seconds !== undefined) return;
        this.index += 1;
        this.stepStart = now;
    }

    /** The state for this bus at this time. A final state stays. */
    observe(bus: readonly BusEntry[], now: number): GuideState {
        if (this.final !== undefined) return this.final;
        const result = this.fromBus(bus) ?? this.fromClock(now);
        if (result.kind !== 'step' && result.kind !== 'waiting') this.final = result;
        return result;
    }

    private fromBus(bus: readonly BusEntry[]): GuideState | undefined {
        const { goal, traps } = this.combo;
        const modes = bus
            .filter((entry) => !this.before.has(entry.key))
            .map((entry) => usbMode(entry)?.id ?? (entry.fastboot === true ? 'fastboot' : undefined))
            .filter((mode) => mode !== undefined);
        // The goal wins over a trap: another phone may start at the same moment.
        if (goal !== undefined && modes.includes(goal)) return { kind: 'done', mode: goal };
        const trap = traps.find(({ mode }) => modes.includes(mode));
        return trap && { kind: 'trapped', mode: trap.mode, hint: trap.hint() };
    }

    private fromClock(now: number): GuideState {
        for (;;) {
            const step = this.combo.steps[this.index];
            if (step === undefined) break;
            if (step.seconds === undefined) return { kind: 'step', index: this.index, step };
            const left = this.stepStart + step.seconds * 1000 - now;
            if (left > 0) {
                return { kind: 'step', index: this.index, step, secondsLeft: Math.ceil(left / 1000) };
            }
            this.index += 1;
            this.stepStart += step.seconds * 1000;
        }
        if (this.combo.goal === undefined) return { kind: 'done' };
        return now - this.stepStart < ANSWER_MS ? { kind: 'waiting' } : { kind: 'missed' };
    }
}
