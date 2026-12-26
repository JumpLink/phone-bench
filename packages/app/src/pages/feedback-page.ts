// How it went, as a public report. Nothing leaves the computer from here: the
// browser opens a prefilled issue, and the person submits it there.

import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio?version=2.0';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import { confirmDialog, errorDialog, saveFile } from '@gjsify/adwaita-app';

import { FEEDBACK_CHECKS, _, fmt } from '@phone-bench/core';

import { OUTCOMES, checkName, firstDraft, outcomeName, reportOf, withCheck } from '../feedback.js';
import type { Draft, Report } from '../feedback.js';
import type { Shell } from '../shell.js';
import { systemName } from '../systems-api.js';
import type { StoredRecord } from '../systems-api.js';
import { dateText, errorText } from '../text.js';
import { CheckRow } from '../widgets/check-row.js';
import '../widgets/pill.js';
import { ReportView } from '../widgets/report-view.js';
import { BenchPage } from './bench-page.js';
import Template, { GTypeName, InternalChildren } from './feedback-page.blp';
import type { Children } from './feedback-page.blp';

GObject.type_ensure(ReportView.$gtype);

export interface FeedbackPage extends Children {
    _preview: ReportView;
}
export class FeedbackPage extends BenchPage {
    static {
        GObject.registerClass({ GTypeName, Template, InternalChildren }, this);
    }

    private readonly stored: StoredRecord;
    private draft: Draft;

    constructor(shell: Shell, stored: StoredRecord) {
        super(shell);
        this.stored = stored;
        this.draft = firstDraft(stored.record);
        const { record } = stored;
        this._about.set_title(
            fmt(_('{system} on {codename}'), {
                system: systemName(shell.bench, record.system),
                codename: record.codename,
            }),
        );
        this._about.set_subtitle(
            [record.version, record.variant, dateText(record.startedAt)].filter(Boolean).join(', '),
        );
        for (const outcome of OUTCOMES) {
            this._outcome.add(new Adw.Toggle({ name: outcome, label: outcomeName(outcome) }));
        }
        // Without an answer no toggle is active: the bench does not answer for the person.
        this._outcome.set_active_name(this.draft.outcome ?? null);
        this._outcome.connect('notify::active-name', () => {
            const outcome = OUTCOMES.find((name) => name === this._outcome.get_active_name());
            if (outcome !== undefined) this.change({ ...this.draft, outcome });
        });
        for (const check of FEEDBACK_CHECKS) {
            this._checks.add(
                new CheckRow(checkName(check), (works) => this.change(withCheck(this.draft, check, works))),
            );
        }
        this.update();
    }

    protected onComment(): void {
        this.change({ ...this.draft, comment: this._comment.text ?? '' });
    }

    protected onOpenIssue(): void {
        void this.openIssue();
    }

    protected onCopy(): void {
        this.copy();
        this.shell.toast(_('Report copied'));
    }

    protected onSave(): void {
        void this.save();
    }

    private get report(): Report | undefined {
        return reportOf(this.stored, this.draft);
    }

    private change(draft: Draft): void {
        this.draft = draft;
        this.update();
    }

    private update(): void {
        const { report } = this;
        const ready = report !== undefined;
        this._missing.set_visible(!ready);
        this._heading.set_visible(ready);
        this._heading.set_subtitle(report?.title ?? '');
        this._preview.set_visible(ready);
        this._preview.text = report?.text ?? '';
        this._long.set_visible(report?.shortened === true);
        this._actions.set_sensitive(ready);
    }

    private copy(): void {
        const { report } = this;
        if (report !== undefined) this.get_clipboard().set(report.text);
    }

    private async openIssue(): Promise<void> {
        const { report } = this;
        if (report === undefined) return;
        if (report.shortened) {
            this.copy();
            const go = await confirmDialog(this, {
                heading: _('Paste the report on GitHub'),
                body: _(
                    'The link holds only the beginning of the report. All of it is copied: on GitHub, delete the text in the form and paste the whole report.',
                ),
                confirmLabel: _('Open GitHub'),
                cancelLabel: _('Cancel'),
            });
            if (!go) return;
        }
        this.shell.open(report.url);
    }

    private async save(): Promise<void> {
        const { report } = this;
        const window = this.get_root();
        if (report === undefined || !(window instanceof Gtk.Window)) return;
        const { system, codename } = this.stored.record;
        const path = await saveFile(window, {
            title: _('Save the report'),
            initialName: `install-report-${system}-${codename}.md`,
        });
        if (path === null) return;
        try {
            Gio.File.new_for_path(path).replace_contents(
                new TextEncoder().encode(`${report.text}\n`),
                null,
                false,
                Gio.FileCreateFlags.NONE,
                null,
            );
            this.shell.toast(_('Report saved'));
        } catch (error) {
            void errorDialog(this, _('The report could not be saved'), errorText(error), _('Close'));
        }
    }
}
