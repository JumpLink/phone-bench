// What the person can do about a run, at the lower edge of its page.

import Adw from 'gi://Adw?version=1';
import GObject from 'gi://GObject?version=2.0';

import { findCombo, profileFor } from '@phone-bench/core';

import { canCancel } from '../install-run.js';
import type { InstallRun, RunState } from '../install-run.js';
import type { Shell } from '../shell.js';
import { Pill } from '../widgets/pill.js';
import { FeedbackPage } from './feedback-page.js';
import Template, { GTypeName, InternalChildren } from './run-buttons.blp';
import type { Children } from './run-buttons.blp';

GObject.type_ensure(Pill.$gtype);

export interface RunButtons extends Children {
    _cancel: Pill;
    _keys: Pill;
    _stuck: Pill;
    _ready: Pill;
    _tell: Pill;
    _report: Pill;
    _again: Pill;
}
export class RunButtons extends Adw.Bin {
    static {
        GObject.registerClass({ GTypeName, Template, InternalChildren }, this);
    }

    private readonly shell: Shell;
    private readonly run: InstallRun;
    private readonly again: () => void;

    constructor(shell: Shell, run: InstallRun, again: () => void) {
        super();
        this.shell = shell;
        this.run = run;
        this.again = again;
    }

    showState(state: RunState): void {
        const { phase, person, stored, touched, cancelAsked } = state;
        const asks = phase === 'installing' && person?.asks === true && !cancelAsked;
        this._cancel.set_visible(canCancel(state));
        this._keys.set_visible(phase === 'installing' && this.wantedCombo() !== undefined);
        this._stuck.set_visible(asks && touched);
        this._ready.set_visible(asks);
        this._tell.set_visible(phase === 'done' && stored !== undefined);
        this._report.set_visible(phase === 'failed' && stored !== undefined);
        const over = phase === 'failed' || phase === 'lost' || phase === 'refused';
        this._again.set_visible(over || phase === 'cancelled');
        // The one thing to do now has the colour; after a failure that is the report.
        if (phase === 'lost' || phase === 'refused') this._again.add_css_class('suggested-action');
        this.set_sensitive(true);
        this.set_visible(this.pills.some((pill) => pill.get_visible()));
    }

    focusFirst(): void {
        this.pills.find((pill) => pill.get_visible())?.grab_focus();
    }

    protected onCancel(): void {
        this.run.cancel();
    }

    protected onKeys(): void {
        this.shell.pushGuide(profileFor(this.run.plan.model), this.wantedCombo());
    }

    protected onReady(): void {
        this.answer(true);
    }

    protected onStuck(): void {
        this.answer(false);
    }

    protected onReport(): void {
        const { stored } = this.run.state;
        if (stored !== undefined) this.shell.push(new FeedbackPage(this.shell, stored));
    }

    protected onAgain(): void {
        this.again();
    }

    private get pills(): readonly Pill[] {
        return [this._cancel, this._keys, this._stuck, this._ready, this._tell, this._report, this._again];
    }

    private answer(worked: boolean): void {
        const { person } = this.run.state;
        if (person === undefined) return;
        this.set_sensitive(false);
        this.run.personDone(person.index, worked);
    }

    /** Where this step wants the phone, when the key guide knows how to get there. */
    private wantedCombo(): string | undefined {
        const { plan, state } = this.run;
        const step = state.person === undefined ? undefined : plan.steps[state.person.index];
        if (step?.kind !== 'person' || step.until === undefined) return undefined;
        return findCombo(profileFor(plan.model), step.until) === undefined ? undefined : step.until;
    }
}
