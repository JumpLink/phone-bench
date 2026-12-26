// The run on the screen: where it is, what the person has to do, and how it ended.

import Adw from 'gi://Adw?version=1';
import GLib from 'gi://GLib?version=2.0';
import GObject from 'gi://GObject?version=2.0';
import type Gtk from 'gi://Gtk?version=4.0';

import { _, fmt, profileFor, stepText } from '@phone-bench/core';
import type { SystemInfo } from '@phone-bench/core';

import { downloaded, isActive } from '../install-run.js';
import type { InstallRun, RunState, StepPhase } from '../install-run.js';
import type { Shell } from '../shell.js';
import { modelName, sentence } from '../text.js';
import { DeviceDrawing } from '../widgets/device-drawing.js';
import { KeysRow } from '../widgets/keys-row.js';
import { LinkRow } from '../widgets/link-row.js';
import { icon, infoRow } from '../widgets/parts.js';
import { ReportView } from '../widgets/report-view.js';
import { RunButtons } from './run-buttons.js';
import Template, { GTypeName, InternalChildren } from './run-view.blp';
import type { Children } from './run-view.blp';

GObject.type_ensure(DeviceDrawing.$gtype);
GObject.type_ensure(KeysRow.$gtype);
GObject.type_ensure(LinkRow.$gtype);
GObject.type_ensure(ReportView.$gtype);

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

export interface RunView extends Children {
    _drawing: DeviceDrawing;
    _guide: LinkRow;
    _keys: KeysRow;
    _message: ReportView;
}
export class RunView extends Adw.Bin {
    static {
        GObject.registerClass({ GTypeName, Template, InternalChildren }, this);
    }

    readonly release: () => void;
    /** For the lower edge of the page. */
    readonly buttons: RunButtons;
    private readonly shell: Shell;
    private readonly system: SystemInfo;
    private readonly run: InstallRun;
    private readonly steps: readonly { row: Adw.ActionRow; image: Gtk.Image }[];
    /** What the buttons are for: only a change of it moves the focus. */
    private asked = '';

    constructor(shell: Shell, system: SystemInfo, run: InstallRun, again: () => void) {
        super();
        this.shell = shell;
        this.system = system;
        this.run = run;
        this.buttons = new RunButtons(shell, run, again);
        this.steps = run.plan.steps.map((step, index) => {
            const row = infoRow(`${index + 1}. ${stepText(step)}`);
            const image = icon(STEP_ICON.waiting);
            row.add_prefix(image);
            this._steps.add(row);
            return { row, image };
        });
        this.release = run.subscribe((state) => this.showState(state));
        this.showState(run.state);
    }

    /** The button that started the run is gone; the focus goes to the first one here. */
    focus(): void {
        // The person may have the key guide open on top.
        if (this.get_mapped()) this.buttons.focusFirst();
    }

    protected onKeys(): void {
        this.shell.pushGuide(profileFor(this.run.plan.model));
    }

    protected onGuide(): void {
        this.shell.open(this.system.guide);
    }

    private showState(state: RunState): void {
        state.steps.forEach((phase, index) => {
            const step = this.steps[index];
            if (step === undefined) return;
            step.image.set_from_icon_name(STEP_ICON[phase]);
            step.row.set_subtitle(stepPhaseName(phase, !isActive(state)));
        });
        const { title, text } = this.words(state);
        this._title.set_label(title);
        if (this._text.get_label() !== text) this._text.set_label(text);
        this._spinner.set_visible(state.phase === 'installing' && state.person?.asks !== true);
        this.showKeys(state);
        this.showBar(state);
        const asked = `${state.phase}/${state.cancelAsked}/${state.touched}/${state.person?.index ?? ''}`;
        if (asked === this.asked) return;
        this.asked = asked;
        this.buttons.showState(state);
        this.showDetails(state);
        this.focus();
    }

    private showKeys({ person, phase }: RunState): void {
        const step = person === undefined ? undefined : this.run.plan.steps[person.index];
        const keys = phase === 'installing' && step?.kind === 'person' ? step.keys : undefined;
        this._drawing.set_visible(keys !== undefined);
        if (keys !== undefined) this._drawing.show_device(profileFor(this.run.plan.model), keys);
    }

    private showBar(state: RunState): void {
        this._bar.set_visible(state.phase === 'preparing');
        const { activity } = state;
        const part = downloaded(this.run.plan, state);
        if (part === undefined) this._bar.pulse();
        else this._bar.set_fraction(part);
        if (activity === undefined) this._bar.set_text(_('Starting'));
        else if (activity.kind === 'verify') {
            this._bar.set_text(fmt(_('Checking {file}'), { file: activity.file }));
        } else if (activity.kind === 'unpack') {
            this._bar.set_text(fmt(_('Unpacking {file}'), { file: activity.file }));
        } else if (activity.kind === 'backup') {
            this._bar.set_text(
                fmt(_('Saving {partition}, which exists only in this phone'), { partition: activity.file }),
            );
        } else {
            const bytes = Object.values(state.received).reduce((sum, value) => sum + value, 0);
            const total = this.run.plan.downloadBytes;
            this._bar.set_text(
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

    private showDetails(state: RunState): void {
        const { phase, error, touched } = state;
        const broke = phase === 'failed' || phase === 'lost';
        const refused = phase === 'refused' && error !== undefined;
        for (const row of [this._slow, this._tell]) row.set_visible(phase === 'done');
        this._dead.set_visible(broke && touched);
        for (const row of [this._retry, this._keys, this._guide]) row.set_visible(broke);
        this._dead.set_subtitle(
            // A package that came over sideload can bring a bootloader of its own.
            this.sentPackage(state)
                ? _('Hold the keys for the bootloader, or for the recovery.')
                : _('Hold the keys for the bootloader. The bench did not touch it, so it still works.'),
        );
        this._retry.set_subtitle(
            touched
                ? _(
                      'Use another cable or USB port if the connection broke. A phone that is still running needs no keys: the bench restarts it.',
                  )
                : _('Check the cable and the message below first.'),
        );
        this._next.set_visible(phase === 'done' || broke);
        this._why.set_visible(refused);
        if (refused) this._reason.set_title(sentence(error));
        this._wrong.set_visible(!refused && error !== undefined);
        this._message.text = error ?? '';
        this._details.set_visible(phase === 'done' || broke || error !== undefined);
    }

    private sentPackage({ steps }: RunState): boolean {
        return this.run.plan.steps.some(
            ({ kind }, index) => kind === 'sideload' && steps[index] !== 'waiting',
        );
    }
}
