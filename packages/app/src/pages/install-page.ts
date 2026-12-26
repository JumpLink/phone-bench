// The install: everything to know first, the confirmation, then the run.

import type Adw from 'gi://Adw?version=1';
import GObject from 'gi://GObject?version=2.0';

import { _, evidenceHint, fmt, installQuestion, stepText } from '@phone-bench/core';
import type { InstallPlan, SystemInfo } from '@phone-bench/core';

import { InstallRun } from '../install-run.js';
import { installProblem } from '../phone-view.js';
import { variantName } from '../release-choice.js';
import type { Shell } from '../shell.js';
import type { DetectedPhone } from '../systems-api.js';
import { errorText, modelName, sentence, sizeText, stepHint } from '../text.js';
import { ask } from '../widgets/ask.js';
import { EvidenceCard } from '../widgets/evidence-card.js';
import { Rows, infoRow } from '../widgets/parts.js';
import { Pill } from '../widgets/pill.js';
import { BenchPage } from './bench-page.js';
import Template, { GTypeName, InternalChildren } from './install-page.blp';
import type { Children } from './install-page.blp';
import { RunView } from './run-view.js';

GObject.type_ensure(EvidenceCard.$gtype);
GObject.type_ensure(Pill.$gtype);

export interface InstallPage extends Children {
    _evidence: EvidenceCard;
    _go: Pill;
}
export class InstallPage extends BenchPage {
    static {
        GObject.registerClass({ GTypeName, Template, InternalChildren }, this);
    }

    private readonly system: SystemInfo;
    private readonly port: string;
    private plan: InstallPlan;
    /** What the plan was made from; the phone may restart into another state while the person reads. */
    private facts: string;
    private readonly erased = new Rows(this._erased);
    private readonly before = new Rows(this._before);
    private readonly steps = new Rows(this._steps);
    /** What is on the page instead of the review. */
    private run: RunView | undefined;
    private question: Adw.AlertDialog | undefined;

    constructor(shell: Shell, system: SystemInfo, plan: InstallPlan, phone: DetectedPhone) {
        super(shell);
        this.set_title(fmt(_('Install {system}'), { system: system.name }));
        this.system = system;
        this.plan = plan;
        this.port = phone.port;
        this.facts = JSON.stringify(phone.facts);
        this.keep(shell.phones.subscribe(() => this.phoneChanged()));
        this.review();
    }

    private review(): void {
        const { plan } = this;
        const { release, model } = plan;
        // It asks about steps that are gone.
        this.question?.force_close();
        const hint = evidenceHint(plan.evidence);
        const what = [release.version, release.channel, ...(release.variant ? [variantName(release)] : [])];
        this._phone.set_subtitle(`${modelName(model)} (${model.codename})`);
        this._release.set_title(this.system.name);
        this._release.set_subtitle(what.join(', '));
        this._evidence.showEvidence(plan.evidence, hint);
        this.erased.show(plan.erases.map((text) => infoRow(text, '', 'user-trash-symbolic')));
        this.before.show(
            [
                ...plan.warnings.filter((text) => text !== hint),
                _('Leave the phone on the cable until the end, and use a cable that sits firmly.'),
            ].map((text) => infoRow(text, '', 'dialog-warning-symbolic')),
        );
        this._download.set_title(sizeText(plan.downloadBytes));
        this._download.set_subtitle(release.files.map(({ name }) => name).join('\n'));
        this.steps.show(
            plan.steps.map((step, index) => infoRow(`${index + 1}. ${stepText(step)}`, stepHint(step))),
        );
        this.showRun(undefined);
        // Other steps are read from the top.
        this._review.get_vadjustment().set_value(0);
        this.check();
    }

    /** The run takes the place of the review and of its button; without one the review is back. */
    private showRun(run: RunView | undefined): void {
        if (this.run !== undefined) this._step.remove(this.run.buttons);
        this.run = run;
        this._running.set_child(run ?? null);
        this._go.set_visible(run === undefined);
        if (run === undefined) {
            this._states.set_visible_child(this._review);
            this._thumb.set_visible(true);
            return;
        }
        const { buttons } = run;
        this._problem.set_visible(false);
        this._step.append(buttons);
        this._states.set_visible_child(this._running);
        const update = (): void => {
            if (this.run === run) this._thumb.set_visible(buttons.get_visible());
        };
        buttons.connect('notify::visible', update);
        update();
    }

    /** The run left the phone in another state than the plan was made for. */
    private again(): void {
        this.review();
        this.phoneChanged();
    }

    private phoneChanged(): void {
        if (this.run !== undefined) return;
        const phone = this.shell.phones.at(this.port);
        const facts = JSON.stringify(phone?.facts);
        if (phone !== undefined && facts !== this.facts && installProblem(this.plan, phone) === undefined) {
            try {
                const plan = this.shell.bench.backend.plan(this.plan.model, this.plan.release, phone.facts);
                this.facts = facts;
                // Other steps need another look and another confirmation.
                if (plan.id !== this.plan.id) {
                    this.plan = plan;
                    this.shell.toast(_('The phone changed, so the steps changed. Read them again.'));
                    this.review();
                    return;
                }
            } catch (error) {
                this.showProblem(sentence(errorText(error)));
                return;
            }
        }
        this.check();
    }

    private check(): void {
        const { phones } = this.shell;
        this.showProblem(installProblem(this.plan, phones.at(this.port), phones.computer));
    }

    private showProblem(problem: string | undefined): void {
        this._problem.set_visible(problem !== undefined);
        this._problem.set_label(problem ?? '');
        this._go.set_sensitive(problem === undefined);
    }

    protected onGo(): void {
        this.question = ask(installQuestion(this.plan, this.port), this, () => this.start());
    }

    private start(): void {
        this.check();
        if (!this._go.get_sensitive()) return;
        const run = new InstallRun(this.shell.bench.backend, this.plan, this.port);
        const view = new RunView(this.shell, this.system, run, () => this.again());
        this.keep(view.release);
        this.showRun(view);
        this.keep(run.subscribe(() => this.set_can_pop(!run.active)));
        this.set_can_pop(false);
        this.shell.install(run);
        view.focus();
    }
}
