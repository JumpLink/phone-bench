// The install: everything to know first, the confirmation, then the run.

import Adw from 'gi://Adw?version=1';
import GObject from 'gi://GObject?version=2.0';
import type Gtk from 'gi://Gtk?version=4.0';

import { _, evidenceHint, fmt, stepText } from '@phone-bench/core';
import type { InstallPlan, SystemInfo } from '@phone-bench/core';

import { InstallRun } from '../install-run.js';
import { installProblem } from '../phone-view.js';
import { variantName } from '../release-choice.js';
import type { Shell } from '../shell.js';
import type { DetectedPhone } from '../systems-api.js';
import { errorText, modelName, sentence, sizeText, stepHint } from '../text.js';
import { evidenceCard, group, infoRow, paragraph, pill } from '../widgets/parts.js';
import { BenchPage } from './bench-page.js';
import { RunView } from './run-view.js';

export class InstallPage extends BenchPage {
    static {
        GObject.registerClass({ GTypeName: 'PhoneBenchInstallPage' }, this);
    }

    private readonly system: SystemInfo;
    private readonly port: string;
    private plan: InstallPlan;
    /** What the plan was made from; the phone may restart into another state while the person reads. */
    private facts: string;
    private run: InstallRun | undefined;
    private entry!: Adw.EntryRow;
    private go!: Gtk.Button;
    private problem!: Gtk.Label;

    constructor(shell: Shell, system: SystemInfo, plan: InstallPlan, phone: DetectedPhone) {
        super(shell, fmt(_('Install {system}'), { system: system.name }));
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
        this.run = undefined;
        // New ones each time: the old ones still have their parent when the review comes back.
        this.entry = new Adw.EntryRow({
            title: fmt(_('Type {codename} to confirm'), { codename: model.codename }),
        });
        this.entry.connect('changed', () => this.check());
        this.go = pill(_('Erase the phone and install'), () => this.start(), 'destructive-action');
        this.problem = paragraph('', 'error');
        const hint = evidenceHint(plan.evidence);
        const what = [release.version, release.channel, ...(release.variant ? [variantName(release)] : [])];
        this.showColumn(
            group('', [
                infoRow(_('Phone'), `${modelName(model)} (${model.codename})`, 'phone-symbolic'),
                infoRow(this.system.name, what.join(', '), 'folder-download-symbolic'),
            ]),
            evidenceCard(plan.evidence),
            group(
                _('This will be erased'),
                plan.erases.map((text) => infoRow(text, '', 'user-trash-symbolic')),
            ),
            group(
                _('Before you start'),
                [
                    ...plan.warnings.filter((text) => text !== hint),
                    _('Leave the phone on the cable until the end, and use a cable that sits firmly.'),
                ].map((text) => infoRow(text, '', 'dialog-warning-symbolic')),
            ),
            group(_('Download'), [
                infoRow(sizeText(plan.downloadBytes), release.files.map(({ name }) => name).join('\n')),
            ]),
            group(
                _('What happens'),
                plan.steps.map((step, index) => infoRow(`${index + 1}. ${stepText(step)}`, stepHint(step))),
                _(
                    'First the bench downloads and checks all files. You can cancel until it starts to write to the phone.',
                ),
            ),
            group(
                _('Are you sure?'),
                [this.entry],
                fmt(
                    _(
                        'The install erases your {phone}. To start it, type the codename of the phone: {codename}',
                    ),
                    {
                        phone: modelName(model),
                        codename: model.codename,
                    },
                ),
            ),
            this.problem,
            this.go,
        );
        this.check();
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
                this.problem.set_label(sentence(errorText(error)));
                this.problem.set_visible(true);
                this.go.set_sensitive(false);
                return;
            }
        }
        this.check();
    }

    private check(): void {
        const problem = installProblem(this.plan, this.shell.phones.at(this.port));
        this.problem.set_visible(problem !== undefined);
        this.problem.set_label(problem ?? '');
        const typed = this.entry.get_text().trim() === this.plan.model.codename;
        this.go.set_sensitive(typed && problem === undefined);
    }

    private start(): void {
        this.check();
        if (!this.go.get_sensitive()) return;
        const run = new InstallRun(this.shell.bench.backend, this.plan, this.port);
        this.run = run;
        const view = new RunView(this.shell, this.system, run, () => this.again());
        this.keep(view.release);
        this.view.set_content(view.widget);
        this.keep(run.subscribe(() => this.set_can_pop(!run.active)));
        this.set_can_pop(false);
        this.shell.install(run);
        view.focus();
    }
}
