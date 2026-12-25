// One install: what has happened so far, and what the person may still do.
//
// `advance` is pure. `InstallRun` feeds it with the events of the backend, so
// the page only draws the state.

import { InstallError, _, installConfirmation } from '@phone-bench/core';
import type { InstallPlan, InstallStep } from '@phone-bench/core';

import type { InstallEvent, StoredRecord, SystemsBackend } from './systems-api.js';
import { errorText } from './text.js';

export type RunPhase =
    /** Downloads and checks. Nothing is written yet. */
    | 'preparing'
    /** From here on nothing may cut it off. */
    | 'installing'
    | 'done'
    | 'failed'
    /** Ended before the first write: by the bench, or by the person. */
    | 'refused'
    | 'cancelled'
    /** The run broke while it wrote, and there is no record of it. */
    | 'lost';

export type StepPhase = 'waiting' | 'running' | 'done' | 'failed';

export interface RunState {
    readonly phase: RunPhase;
    readonly cancelAsked: boolean;
    readonly activity?: {
        readonly kind: 'download' | 'verify' | 'unpack' | 'backup';
        /** The file, or the partition that is saved. */
        readonly file: string;
    };
    /** Bytes by file. */
    readonly received: Readonly<Record<string, number>>;
    readonly totals: Readonly<Record<string, number>>;
    readonly steps: readonly StepPhase[];
    /** What the person has to do now. `asks`: only the person can say that it is done. */
    readonly person?: { readonly index: number; readonly text: string; readonly asks: boolean };
    /** A step that writes has started: the old system may be gone. */
    readonly touched: boolean;
    readonly stored?: StoredRecord;
    readonly error?: string;
}

const writes = (step: InstallStep | undefined): boolean =>
    step?.kind === 'flash' || step?.kind === 'erase' || step?.kind === 'sideload';

/** Until the first write the person may stop at any time. */
export const canCancel = (state: RunState): boolean =>
    isActive(state) && !state.touched && !state.cancelAsked;

export const isActive = ({ phase }: RunState): boolean => phase === 'preparing' || phase === 'installing';

export function firstState(plan: InstallPlan): RunState {
    return {
        phase: 'preparing',
        cancelAsked: false,
        received: {},
        totals: Object.fromEntries(
            plan.release.files.flatMap(({ name, size }) => (size === undefined ? [] : [[name, size]])),
        ),
        steps: plan.steps.map(() => 'waiting'),
        touched: false,
    };
}

export function advance(plan: InstallPlan, state: RunState, event: InstallEvent): RunState {
    switch (event.kind) {
        case 'download': {
            const { file, received, total } = event;
            return {
                ...state,
                activity: { kind: 'download', file },
                received: { ...state.received, [file]: received },
                ...(total !== undefined && { totals: { ...state.totals, [file]: total } }),
            };
        }
        case 'verify':
        case 'unpack': {
            const { kind, file } = event;
            const size = state.totals[file];
            return {
                ...state,
                activity: { kind, file },
                // A file from the cache is checked without a download.
                ...(size !== undefined && { received: { ...state.received, [file]: size } }),
            };
        }
        case 'backup':
            return { ...state, activity: { kind: 'backup', file: event.partition } };
        case 'backup-done':
        case 'ready': {
            const { activity: _activity, ...rest } = state;
            return event.kind === 'ready' ? { ...rest, phase: 'installing' } : rest;
        }
        case 'step':
        case 'person': {
            const { activity: _activity, person: _person, ...rest } = state;
            const { index } = event;
            const step = plan.steps[index];
            return {
                ...rest,
                phase: 'installing',
                steps: state.steps.map((phase, at) => (at === index ? 'running' : phase)),
                touched: state.touched || writes(step),
                ...(event.kind === 'person' && {
                    person: {
                        index,
                        text: event.text,
                        asks: step?.kind !== 'person' || step.until === undefined,
                    },
                }),
            };
        }
        case 'step-done': {
            const { person, ...rest } = state;
            return {
                ...rest,
                steps: state.steps.map((phase, at) => (at === event.index ? 'done' : phase)),
                ...(person !== undefined && person.index !== event.index && { person }),
            };
        }
    }
}

/** The end with a record. The record counts more than the events before it. */
export function finished(state: RunState, stored: StoredRecord): RunState {
    const { person: _person, activity: _activity, ...rest } = state;
    const { result, failedStep, error } = stored.record;
    if (result === 'done') {
        return { ...rest, phase: 'done', steps: state.steps.map(() => 'done'), stored };
    }
    return {
        ...rest,
        phase: 'failed',
        steps: state.steps.map((phase, at) =>
            at + 1 === failedStep || phase === 'running' ? 'failed' : phase,
        ),
        stored,
        ...(error !== undefined && { error }),
    };
}

/** The end without a record. */
export function broken(state: RunState, error: unknown): RunState {
    const { person: _person, activity: _activity, ...rest } = state;
    // The bench throws its own errors only before the first write; after it there is a record.
    if (state.touched && !(error instanceof InstallError)) {
        return { ...rest, phase: 'lost', error: errorText(error) };
    }
    if (state.cancelAsked) return { ...rest, phase: 'cancelled', touched: false };
    return { ...rest, phase: 'refused', touched: false, error: errorText(error) };
}

/** From 0 to 1, or undefined while a size is unknown. */
export function downloaded(plan: InstallPlan, { received, totals }: RunState): number | undefined {
    const names = plan.release.files.map(({ name }) => name);
    if (names.some((name) => totals[name] === undefined)) return undefined;
    const sum = (values: Readonly<Record<string, number>>): number =>
        names.reduce((all, name) => all + (values[name] ?? 0), 0);
    const total = sum(totals);
    return total === 0 ? undefined : Math.min(1, sum(received) / total);
}

export class InstallRun {
    readonly plan: InstallPlan;
    private readonly backend: SystemsBackend;
    private readonly port: string;
    private readonly listeners = new Set<(state: RunState) => void>();
    /** What the person said about a step: true when it is done, false when it did not work. */
    private readonly said = new Map<number, boolean>();
    private readonly waiting = new Map<number, (worked: boolean) => void>();
    state: RunState;

    constructor(backend: SystemsBackend, plan: InstallPlan, port: string) {
        this.backend = backend;
        this.plan = plan;
        this.port = port;
        this.state = firstState(plan);
    }

    get active(): boolean {
        return isActive(this.state);
    }

    subscribe(listener: (state: RunState) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    /** Resolves when the run has ended, well or not. */
    async start(): Promise<void> {
        try {
            const stored = await this.backend.install(this.plan, {
                port: this.port,
                confirm: installConfirmation(this.plan, this.port),
                onEvent: (event) => this.set(advance(this.plan, this.state, event)),
                personDone: (index) => this.personSays(index),
                cancelled: () => this.state.cancelAsked,
            });
            this.set(finished(this.state, stored));
        } catch (error) {
            this.set(broken(this.state, error));
        }
    }

    /** Asks the run to end before the first write; afterwards this does nothing. */
    cancel(): void {
        if (canCancel(this.state)) this.set({ ...this.state, cancelAsked: true });
    }

    /** The person did the step. The backend may ask for it before or after. */
    personDone(index: number, worked = true): void {
        this.said.set(index, worked);
        this.waiting.get(index)?.(worked);
        this.waiting.delete(index);
    }

    private async personSays(index: number): Promise<void> {
        const worked =
            this.said.get(index) ??
            (await new Promise<boolean>((resolve) => this.waiting.set(index, resolve)));
        if (!worked) throw new InstallError(_('the person at the phone says that this step did not work'));
    }

    private set(state: RunState): void {
        this.state = state;
        for (const listener of this.listeners) listener(state);
    }
}
