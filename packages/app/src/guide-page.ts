// One device: its drawing, its key combinations, and the run through one.

import Adw from 'gi://Adw?version=1';
import GLib from 'gi://GLib?version=2.0';
import GObject from 'gi://GObject?version=2.0';

import { GuideRun, _, _n, fmt, keyName, modeHint, modeName } from '@phone-bench/core';
import type { Combo, DeviceProfile, GuideState } from '@phone-bench/core';

import { busEntry } from './bus-watcher.js';
import type { BusWatcher } from './bus-watcher.js';
import Template, { GTypeName, InternalChildren } from './guide-page.blp';
import type { Children } from './guide-page.blp';
import { DeviceDrawing } from './widgets/device-drawing.js';
import { linkRow } from './widgets/parts.js';

GObject.type_ensure(DeviceDrawing.$gtype);

/** Monotonic milliseconds: a clock correction must not skip a step. */
const now = (): number => GLib.get_monotonic_time() / 1000;

export interface GuidePage extends Children {
    _drawing: DeviceDrawing;
}
export class GuidePage extends Adw.NavigationPage {
    static {
        GObject.registerClass({ GTypeName, Template, InternalChildren }, this);
    }

    private readonly bus: BusWatcher;
    private readonly profile: DeviceProfile;
    private run: GuideRun | undefined;
    private action: () => void = () => {};
    /** Drops the bus subscription. The window calls it when the page goes away. */
    readonly release: () => void;

    constructor(bus: BusWatcher, profile: DeviceProfile) {
        super({ title: profile.name });
        this.bus = bus;
        this.profile = profile;
        this._typical.set_visible(profile.typical === true);
        this._unknown.set_visible(profile.combos.length === 0);
        for (const combo of profile.combos) {
            this._combos.add(linkRow(combo.name(), this.keysOf(combo), () => this.prepare(combo)));
        }
        this.release = bus.subscribe(() => this.tick());
        this.showChoice();
    }

    protected onPrimary(): void {
        this.action();
    }

    /** Shows the notes of a combination and waits for the person to start. */
    prepare(combo: Combo, reason = ''): void {
        this.run = undefined;
        this._notice.set_title(reason);
        this._notice.set_revealed(reason !== '');
        const keys = [...new Set(combo.steps.flatMap(({ hold }) => hold))];
        this.show_({
            title: combo.name(),
            text: [...combo.notes(), this.goalText(combo)].join('\n'),
            primary: _('Start'),
            action: () => this.start(combo),
        });
        this._drawing.show_device(this.profile, keys);
    }

    private goalText(combo: Combo): string {
        return combo.goal === undefined
            ? _('The steps run on a timer. Look at the drawing for the keys.')
            : _('The steps run on a timer, and this window tells you when the device has answered.');
    }

    protected showChoice(): void {
        this.run = undefined;
        this._notice.set_revealed(false);
        this._heading.set_visible(false);
        this._text.set_visible(false);
        this._count.set_visible(false);
        this._primary.set_visible(false);
        this._cancel.set_visible(false);
        this._combos.set_visible(true);
        this._drawing.show_device(this.profile);
    }

    private start(combo: Combo): void {
        this.run = new GuideRun(combo, this.bus.devices.map(busEntry), now());
        this.tick();
    }

    private tick(): void {
        if (this.run === undefined) return;
        this.render(this.run, this.run.observe(this.bus.devices.map(busEntry), now()));
    }

    private render(run: GuideRun, state: GuideState): void {
        const { combo } = run;
        const again = { primary: _('Try again'), action: () => this.prepare(combo) };
        switch (state.kind) {
            case 'step': {
                const { index, step, secondsLeft } = state;
                this.show_({
                    title: fmt(_('Step {number} of {total}'), {
                        number: String(index + 1),
                        total: String(combo.steps.length),
                    }),
                    text: step.text(),
                    count:
                        secondsLeft === undefined
                            ? undefined
                            : fmt(_n('{seconds} second', '{seconds} seconds', secondsLeft), {
                                  seconds: String(secondsLeft),
                              }),
                    ...(secondsLeft === undefined && { primary: _('Next'), action: () => run.next(now()) }),
                });
                this._drawing.show_device(this.profile, step.hold);
                return;
            }
            case 'waiting':
                this.show_({
                    title: _('Waiting for the device'),
                    text: _('The steps are over. Keep holding the keys until the device answers.'),
                });
                return;
            case 'done':
                this.finish();
                this.show_({
                    title: state.mode === undefined ? _('Done') : _('Got it, you can let go'),
                    text:
                        state.mode === undefined
                            ? _('Let go of the keys.')
                            : `${modeName(state.mode)}\n${modeHint(state.mode)}`,
                    primary: _('Close'),
                    action: () => this.showChoice(),
                });
                return;
            case 'trapped':
                this.finish();
                this.show_({
                    title: fmt(_('Wrong mode: {mode}'), { mode: modeName(state.mode) }),
                    text: state.hint,
                    ...again,
                });
                return;
            case 'missed':
                this.finish();
                this.show_({
                    title: _('The device did not answer'),
                    text: _('Let go of the keys, check the cable and try again.'),
                    ...again,
                });
        }
    }

    private finish(): void {
        this.run = undefined;
        this._drawing.show_device(this.profile);
    }

    private show_(view: {
        title: string;
        text: string;
        count?: string;
        primary?: string;
        action?: () => void;
    }): void {
        this._combos.set_visible(false);
        this._heading.set_visible(true);
        this._heading.set_label(view.title);
        this._text.set_visible(true);
        if (this._text.get_label() !== view.text) this._text.set_label(view.text);
        this._count.set_visible(view.count !== undefined);
        this._count.set_label(view.count ?? '');
        this._primary.set_visible(view.primary !== undefined);
        this._primary.set_label(view.primary ?? '');
        this.action = view.action ?? (() => {});
        this._cancel.set_visible(true);
    }

    private keysOf(combo: Combo): string {
        const last = [...combo.steps].reverse().find(({ hold }) => hold.length > 0);
        return (last?.hold ?? []).map(keyName).join(' + ');
    }
}
