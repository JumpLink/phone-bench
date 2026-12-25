// How it went, as a public report. Nothing leaves the computer from here: the
// browser opens a prefilled issue, and the person submits it there.

import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio?version=2.0';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import { confirmDialog, errorDialog, saveFile } from '@gjsify/adwaita-app';

import { FEEDBACK_CHECKS, _, fmt } from '@phone-bench/core';
import type { FeedbackCheck } from '@phone-bench/core';

import { OUTCOMES, checkName, firstDraft, outcomeName, reportOf, withCheck } from '../feedback.js';
import type { Draft, Report } from '../feedback.js';
import type { Shell } from '../shell.js';
import { systemName } from '../systems-api.js';
import type { StoredRecord } from '../systems-api.js';
import { dateText, errorText } from '../text.js';
import { group, infoRow, paragraph, pill, pills, reportView, speak } from '../widgets/parts.js';
import { BenchPage } from './bench-page.js';

const ANSWERS = ['yes', 'no', 'untried'] as const;

function answerName(answer: (typeof ANSWERS)[number]): string {
    if (answer === 'yes') return _('Yes');
    return answer === 'no' ? _('No') : _('Not tried');
}

export class FeedbackPage extends BenchPage {
    static {
        GObject.registerClass({ GTypeName: 'PhoneBenchFeedbackPage' }, this);
    }

    private readonly stored: StoredRecord;
    private draft: Draft;
    private readonly preview = reportView(_('The report'));
    private readonly issueTitle = infoRow(_('Title'));
    private readonly missing = paragraph(_('Choose how it went to see the report.'), 'dimmed');
    private readonly long = paragraph(
        _('The report is too long for a link. The bench copies all of it, and you paste it on GitHub.'),
    );
    private readonly actions: readonly Gtk.Button[];

    constructor(shell: Shell, stored: StoredRecord) {
        super(shell, _('Report an install'));
        this.stored = stored;
        this.draft = firstDraft(stored.record);
        const { record } = stored;
        const about = [record.version, record.variant, dateText(record.startedAt)].filter(Boolean).join(', ');

        this.actions = [
            pill(_('Open as a GitHub issue'), () => void this.openIssue(), 'suggested-action'),
            pill(_('Copy'), () => {
                this.copy();
                this.shell.toast(_('Report copied'));
            }),
            pill(_('Save as a file'), () => void this.save()),
        ];
        this.showColumn(
            group('', [
                infoRow(
                    fmt(_('{system} on {codename}'), {
                        system: systemName(shell.bench, record.system),
                        codename: record.codename,
                    }),
                    about,
                    'phone-symbolic',
                ),
            ]),
            group(_('How did it go?'), [this.outcomeChoice()]),
            group(
                _('What works?'),
                FEEDBACK_CHECKS.map((check) => this.checkRow(check)),
                _('Only what you have tried yourself.'),
            ),
            this.comment(),
            group(
                _('This is the report'),
                [this.missing, this.issueTitle, this.preview.widget],
                _(
                    'Exactly this text. The bench has taken out what it knows to be private, such as the serial number. Please read it once more.',
                ),
            ),
            group(
                _('Share it'),
                [],
                _(
                    'Nothing is sent from here. The button opens GitHub in your browser with the report filled in, and only when you submit it there it is sent. The issue is public: everybody can read it, together with the name of your GitHub account.',
                ),
            ),
            this.long,
            pills(...this.actions),
        );
        this.update();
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
        this.missing.set_visible(report === undefined);
        this.issueTitle.set_visible(report !== undefined);
        this.issueTitle.set_subtitle(report?.title ?? '');
        this.preview.widget.set_visible(report !== undefined);
        this.preview.show(report?.text ?? '');
        this.long.set_visible(report?.shortened === true);
        for (const button of this.actions) button.set_sensitive(report !== undefined);
    }

    private outcomeChoice(): Gtk.Widget {
        const choice = new Adw.ToggleGroup({ homogeneous: true });
        for (const outcome of OUTCOMES) {
            choice.add(new Adw.Toggle({ name: outcome, label: outcomeName(outcome) }));
        }
        // Without an answer no toggle is active: the bench does not answer for the person.
        choice.set_active_name(this.draft.outcome ?? null);
        speak(choice, _('How did it go?'));
        choice.connect('notify::active-name', () => {
            const outcome = OUTCOMES.find((name) => name === choice.get_active_name());
            if (outcome !== undefined) this.change({ ...this.draft, outcome });
        });
        return choice;
    }

    /** The answers wrap below the name on a narrow window. */
    private checkRow(check: FeedbackCheck): Gtk.Widget {
        const choice = new Adw.ToggleGroup({ valign: Gtk.Align.CENTER });
        for (const answer of ANSWERS) choice.add(new Adw.Toggle({ name: answer, label: answerName(answer) }));
        choice.set_active_name('untried');
        speak(choice, checkName(check));
        choice.connect('notify::active-name', () => {
            const answer = choice.get_active_name();
            this.change(withCheck(this.draft, check, answer === 'untried' ? undefined : answer === 'yes'));
        });
        const line = new Adw.WrapBox({
            childSpacing: 12,
            lineSpacing: 6,
            justify: Adw.JustifyMode.SPREAD,
            justifyLastLine: true,
            marginTop: 9,
            marginBottom: 9,
            marginStart: 12,
            marginEnd: 12,
        });
        line.append(paragraph(checkName(check)));
        line.append(choice);
        return new Adw.PreferencesRow({ child: line, activatable: false, focusable: false });
    }

    private comment(): Gtk.Widget {
        const view = new Gtk.TextView({
            wrapMode: Gtk.WrapMode.WORD_CHAR,
            heightRequest: 96,
            topMargin: 12,
            bottomMargin: 12,
            leftMargin: 12,
            rightMargin: 12,
            acceptsTab: false,
            hexpand: true,
        });
        view.add_css_class('report');
        speak(view, _('Comment'));
        const buffer = view.get_buffer();
        buffer.connect('changed', () => this.change({ ...this.draft, comment: buffer.text ?? '' }));
        const frame = new Gtk.Box();
        frame.add_css_class('card');
        frame.append(view);
        return group(
            _('Comment'),
            [frame],
            _(
                'What went differently than expected? Write in English if you can, and leave out names and numbers.',
            ),
        );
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
