// The run on the screen: where it is, what the person has to do, and how it ended.

import Adw from 'gi://Adw?version=1';
import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango?version=1.0';

import { _, findCombo, fmt, profileFor, stepText } from '@phone-bench/core';
import type { SystemInfo } from '@phone-bench/core';

import { canCancel, downloaded, isActive } from '../install-run.js';
import type { InstallRun, RunState, StepPhase } from '../install-run.js';
import type { Shell } from '../shell.js';
import { modelName, sentence } from '../text.js';
import { DeviceDrawing } from '../widgets/device-drawing.js';
import {
    column,
    group,
    icon,
    infoRow,
    keysRow,
    pill,
    pills,
    reportView,
    scrolled,
} from '../widgets/parts.js';
import { FeedbackPage } from './feedback-page.js';

const STEP_ICON: Readonly<Record<StepPhase, string>> = {
    waiting: 'content-loading-symbolic',
    running: 'media-playback-start-symbolic',
    done: 'object-select-symbolic',
    failed: 'dialog-error-symbolic',
};

function stepPhaseName(phase: StepPhase, ended: boolean): string {
    switch (phase) {
        case 'waiting':
            return ended ? _('Did not run') : _('Waiting');
        case 'running':
            return _('Running now');
        case 'done':
            return _('Done');
        case 'failed':
            return _('Failed');
    }
}

const CANCELLING = (): { title: string; text: string } => ({
    title: _('Cancelling'),
    text: _('The bench stops as soon as it can. Nothing is written to the phone.'),
});

export class RunView {
    readonly widget: Gtk.Widget;
    readonly release: () => void;
    private readonly shell: Shell;
    private readonly system: SystemInfo;
    private readonly run: InstallRun;
    private readonly again: () => void;

    private readonly title = new Gtk.Label({ wrap: true, justify: Gtk.Justification.CENTER });
    /** Screen readers say a new text at once: the person may be looking at the phone. */
    private readonly text = new Gtk.Label({
        wrap: true,
        justify: Gtk.Justification.CENTER,
        accessibleRole: Gtk.AccessibleRole.STATUS,
    });
    private readonly bar = new Gtk.ProgressBar({
        showText: true,
        ellipsize: Pango.EllipsizeMode.MIDDLE,
    });
    private readonly spinner = new Adw.Spinner({
        widthRequest: 32,
        heightRequest: 32,
        halign: Gtk.Align.CENTER,
    });
    /** The phone with the keys to hold, while a step needs them. */
    private readonly drawing = new DeviceDrawing();
    /** For the lower edge of the page. */
    readonly buttons = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL });
    private readonly details = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 24 });
    private readonly steps: { row: Adw.ActionRow; image: Gtk.Image }[] = [];
    /** What the buttons are for: a rebuild on every event would take the focus away. */
    private asked = '';

    constructor(shell: Shell, system: SystemInfo, run: InstallRun, again: () => void) {
        this.shell = shell;
        this.system = system;
        this.run = run;
        this.again = again;
        this.title.add_css_class('title-2');
        const rows = run.plan.steps.map((step, index) => {
            const row = infoRow(`${index + 1}. ${stepText(step)}`);
            const image = icon(STEP_ICON.waiting);
            row.add_prefix(image);
            this.steps.push({ row, image });
            return row;
        });
        this.widget = scrolled(
            column([
                this.title,
                this.text,
                this.drawing,
                this.spinner,
                this.bar,
                this.details,
                group(_('Steps'), rows),
            ]),
        );
        this.release = run.subscribe((state) => this.show(state));
        this.show(run.state);
    }

    /** The button that started the run is gone; the focus goes to the first one here. */
    focus(): void {
        // The person may have the key guide open on top.
        if (this.widget.get_mapped()) this.buttons.child_focus(Gtk.DirectionType.TAB_FORWARD);
    }

    private show(state: RunState): void {
        state.steps.forEach((phase, index) => {
            const step = this.steps[index];
            if (step === undefined) return;
            step.image.set_from_icon_name(STEP_ICON[phase]);
            step.row.set_subtitle(stepPhaseName(phase, !isActive(state)));
        });
        const { title, text } = this.words(state);
        this.title.set_label(title);
        if (this.text.get_label() !== text) this.text.set_label(text);
        this.spinner.set_visible(state.phase === 'installing' && state.person?.asks !== true);
        this.showKeys(state);
        this.showBar(state);
        const asked = `${state.phase}/${state.cancelAsked}/${state.touched}/${state.person?.index ?? ''}`;
        if (asked === this.asked) return;
        this.asked = asked;
        this.replace(this.buttons, this.buttonsFor(state));
        this.replace(this.details, this.detailsFor(state));
        this.focus();
    }

    private showKeys({ person, phase }: RunState): void {
        const step = person === undefined ? undefined : this.run.plan.steps[person.index];
        const keys = phase === 'installing' && step?.kind === 'person' ? step.keys : undefined;
        this.drawing.set_visible(keys !== undefined);
        if (keys !== undefined) this.drawing.show_device(profileFor(this.run.plan.model), keys);
    }

    private replace(box: Gtk.Box, children: readonly Gtk.Widget[]): void {
        for (let old = box.get_first_child(); old !== null; old = box.get_first_child()) box.remove(old);
        for (const child of children) box.append(child);
        box.set_visible(children.length > 0);
    }

    private showBar(state: RunState): void {
        this.bar.set_visible(state.phase === 'preparing');
        const { activity } = state;
        const part = downloaded(this.run.plan, state);
        if (part === undefined) this.bar.pulse();
        else this.bar.set_fraction(part);
        if (activity === undefined) this.bar.set_text(_('Starting'));
        else if (activity.kind === 'verify') {
            this.bar.set_text(fmt(_('Checking {file}'), { file: activity.file }));
        } else if (activity.kind === 'unpack') {
            this.bar.set_text(fmt(_('Unpacking {file}'), { file: activity.file }));
        } else if (activity.kind === 'backup') {
            this.bar.set_text(
                fmt(_('Saving {partition}, which exists only in this phone'), { partition: activity.file }),
            );
        } else {
            const bytes = Object.values(state.received).reduce((sum, value) => sum + value, 0);
            const total = this.run.plan.downloadBytes;
            this.bar.set_text(
                total === undefined
                    ? fmt(_('{received} downloaded'), { received: GLib.format_size(bytes) })
                    : fmt(_('{received} of {total}'), {
                          received: GLib.format_size(bytes),
                          total: GLib.format_size(total),
                      }),
            );
        }
    }

    private words(state: RunState): { title: string; text: string } {
        const phone = modelName(this.run.plan.model);
        const system = this.system.name;
        switch (state.phase) {
            case 'preparing':
                return state.cancelAsked
                    ? CANCELLING()
                    : {
                          title: _('Downloading and checking'),
                          text: _('Nothing is written to the phone yet. You can still cancel.'),
                      };
            case 'installing':
                if (state.cancelAsked) return CANCELLING();
                if (state.person !== undefined) {
                    const { text, asks } = state.person;
                    return {
                        title: _('Your hands are needed'),
                        text: asks
                            ? text
                            : `${text}\n${_('The install goes on by itself when the phone is ready.')}`,
                    };
                }
                return {
                    title: _('Installing'),
                    text: !state.touched
                        ? _('Nothing is written to the phone yet. You can still cancel.')
                        : _(
                              'Do not unplug the phone and do not press its keys. The install cannot be cancelled now: a half-written phone does not start.',
                          ),
                };
            case 'done':
                return {
                    title: fmt(_('{system} is on the phone'), { system }),
                    text: fmt(
                        _(
                            'The {phone} starts into the new system. The first start can take several minutes. You can unplug the cable once it is up.',
                        ),
                        { phone },
                    ),
                };
            case 'failed':
            case 'lost':
                return {
                    title: _('The install failed'),
                    text: state.touched
                        ? _(
                              'Part of the new system may be on the phone, so it may not start. That can usually be repaired: leave it on the cable and read on.',
                          )
                        : _(
                              'The bench had not written anything yet, so the old system should still be there.',
                          ),
                };
            case 'refused':
                return {
                    title: _('The install did not start'),
                    text: _('Nothing was written to the phone.'),
                };
            case 'cancelled':
                return {
                    title: _('Cancelled'),
                    text: _('Nothing was written to the phone. It is as it was before.'),
                };
        }
    }

    private buttonsFor(state: RunState): Gtk.Widget[] {
        const { stored, person } = state;
        const again = (style?: string): Gtk.Widget => pill(_('Try again'), this.again, style);
        switch (state.phase) {
            case 'preparing':
                return canCancel(state) ? [this.cancelButton()] : [];
            case 'installing': {
                if (person === undefined) return canCancel(state) ? [this.cancelButton()] : [];
                const buttons = canCancel(state) ? [this.cancelButton()] : [];
                const keys = this.keysButton(person.index);
                if (keys !== undefined) buttons.push(keys);
                if (person.asks && !state.cancelAsked) {
                    const says = (label: string, worked: boolean, style?: string): Gtk.Button => {
                        const answer = (): void => {
                            box.set_sensitive(false);
                            this.run.personDone(person.index, worked);
                        };
                        return pill(label, answer, style);
                    };
                    if (state.touched) buttons.push(says(_('It did not work'), false));
                    buttons.push(says(_('I have done this'), true, 'suggested-action'));
                }
                if (buttons.length === 0) return [];
                const box = pills(...buttons);
                return [box];
            }
            case 'done':
                return stored === undefined ? [] : [this.feedbackButton(state, _('Say how it went'))];
            case 'failed':
                return [
                    pills(
                        ...(stored === undefined
                            ? []
                            : [this.feedbackButton(state, _('Report the problem'))]),
                        again(),
                    ),
                ];
            case 'lost':
            case 'refused':
                return [again('suggested-action')];
            case 'cancelled':
                return [again()];
        }
    }

    private readonly cancelButton = (): Gtk.Widget => pill(_('Cancel'), () => this.run.cancel());

    private feedbackButton({ stored }: RunState, label: string): Gtk.Widget {
        return pill(
            label,
            () => {
                if (stored !== undefined) this.shell.push(new FeedbackPage(this.shell, stored));
            },
            'suggested-action',
        );
    }

    /** The key guide, when it knows how to get where this step wants the phone. */
    private keysButton(index: number): Gtk.Widget | undefined {
        const step = this.run.plan.steps[index];
        if (step?.kind !== 'person' || step.until === undefined) return undefined;
        const { until } = step;
        const profile = profileFor(this.run.plan.model);
        if (findCombo(profile, until) === undefined) return undefined;
        return pill(_('Show the keys'), () => this.shell.pushGuide(profile, until));
    }

    private detailsFor(state: RunState): Gtk.Widget[] {
        const { phase, error, touched } = state;
        const broke = phase === 'failed' || phase === 'lost';
        const next: Gtk.Widget[] = [];
        if (phase === 'done') {
            next.push(
                infoRow(
                    _('It does not start?'),
                    _(
                        'Wait ten minutes. If nothing changes, hold the keys for the bootloader and install again.',
                    ),
                ),
                infoRow(
                    _('Help the next person'),
                    _('Say how it went, so that others know whether this system works on this phone.'),
                ),
            );
        } else if (broke) {
            next.push(
                ...(touched
                    ? [
                          infoRow(
                              _('The phone does not start?'),
                              // A package that came over sideload can bring a bootloader of its own.
                              this.sentPackage(state)
                                  ? _('Hold the keys for the bootloader, or for the recovery.')
                                  : _(
                                        'Hold the keys for the bootloader. The bench did not touch it, so it still works.',
                                    ),
                          ),
                          infoRow(
                              _('Try again'),
                              _(
                                  'Use another cable or USB port if the connection broke. A phone that is still running needs no keys: the bench restarts it.',
                              ),
                          ),
                      ]
                    : [infoRow(_('Try again'), _('Check the cable and the message below first.'))]),
                keysRow(() => this.shell.pushGuide(profileFor(this.run.plan.model))),
                this.guideRow(),
            );
        }
        const parts: Gtk.Widget[] = [];
        if (next.length > 0) parts.push(group(_('What to do next'), next));
        if (error !== undefined) {
            if (phase === 'refused') parts.push(group(_('Why'), [infoRow(sentence(error))]));
            else {
                const message = reportView(_('Message of the failure'));
                message.show(error);
                parts.push(group(_('What went wrong'), [message.widget]));
            }
        }
        return parts;
    }

    private sentPackage({ steps }: RunState): boolean {
        return this.run.plan.steps.some(
            ({ kind }, index) => kind === 'sideload' && steps[index] !== 'waiting',
        );
    }

    private guideRow(): Gtk.Widget {
        const row = infoRow(
            _('Still stuck?'),
            _('The install guide of the project knows the usual problems.'),
        );
        row.set_activatable(true);
        row.add_suffix(icon('adw-external-link-symbolic'));
        row.connect('activated', () => this.shell.open(this.system.guide));
        return row;
    }
}
