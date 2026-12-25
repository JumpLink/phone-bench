// One device: its drawing, its key combinations, and the run through one.

import Adw from 'gi://Adw?version=1';
import GLib from 'gi://GLib?version=2.0';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

import { GuideRun, _, _n, fmt, keyName, modeHint, modeName } from '@phone-bench/core';
import type { Combo, DeviceProfile, GuideState } from '@phone-bench/core';

import { busEntry } from './bus-watcher.js';
import type { BusWatcher } from './bus-watcher.js';
import { DeviceDrawing } from './widgets/device-drawing.js';
import { infoRow, paragraph } from './widgets/parts.js';

/** Monotonic milliseconds: a clock correction must not skip a step. */
const now = (): number => GLib.get_monotonic_time() / 1000;

export class GuidePage extends Adw.NavigationPage {
    static {
        GObject.registerClass({ GTypeName: 'PhoneBenchGuidePage' }, this);
    }

    private readonly bus: BusWatcher;
    private readonly profile: DeviceProfile;
    private readonly drawing = new DeviceDrawing();
    private readonly title_ = new Gtk.Label({ wrap: true, justify: Gtk.Justification.CENTER });
    /** A status for screen readers: they say the next step at once, while the person looks at the device. */
    private readonly text = new Gtk.Label({
        wrap: true,
        justify: Gtk.Justification.CENTER,
        accessibleRole: Gtk.AccessibleRole.STATUS,
    });
    private readonly count = new Gtk.Label();
    private readonly primary = new Gtk.Button({ halign: Gtk.Align.CENTER });
    private readonly cancel = new Gtk.Button({ halign: Gtk.Align.CENTER });
    private readonly combos = new Adw.PreferencesGroup();
    private readonly typical = paragraph(
        _('This drawing is typical for the maker. On your phone the keys may sit a little elsewhere.'),
        'dimmed',
        'caption',
    );
    private readonly notice = new Adw.Banner();
    private run: GuideRun | undefined;
    private onPrimary: () => void = () => {};
    /** Drops the bus subscription. The window calls it when the page goes away. */
    readonly release: () => void;

    constructor(bus: BusWatcher, profile: DeviceProfile) {
        super({ title: profile.name });
        this.bus = bus;
        this.profile = profile;

        this.title_.add_css_class('title-2');
        this.count.add_css_class('title-1');
        this.count.add_css_class('numeric');
        this.primary.add_css_class('pill');
        this.primary.add_css_class('suggested-action');
        this.cancel.add_css_class('pill');
        this.cancel.set_label(_('Cancel'));
        this.primary.connect('clicked', () => this.onPrimary());
        this.cancel.connect('clicked', () => this.showChoice());
        this.combos.set_title(_('Key combinations'));
        if (profile.combos.length === 0) {
            this.combos.add(
                infoRow(
                    _('No combination known'),
                    _(
                        'The bench has no source for the keys of this phone. The guide of the system names them.',
                    ),
                ),
            );
        }
        this.typical.set_visible(profile.typical === true);
        this.typical.set_justify(Gtk.Justification.CENTER);
        this.typical.set_xalign(0.5);
        for (const combo of profile.combos) {
            const row = new Adw.ActionRow({
                title: combo.name(),
                subtitle: this.keysOf(combo),
                activatable: true,
                useMarkup: false,
            });
            row.add_suffix(new Gtk.Image({ iconName: 'go-next-symbolic' }));
            row.connect('activated', () => this.prepare(combo));
            this.combos.add(row);
        }

        const buttons = new Gtk.Box({ spacing: 12, halign: Gtk.Align.CENTER });
        buttons.append(this.cancel);
        buttons.append(this.primary);
        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 12,
            marginTop: 12,
            marginBottom: 24,
            marginStart: 12,
            marginEnd: 12,
        });
        const children = [
            this.drawing,
            this.typical,
            this.title_,
            this.text,
            this.count,
            buttons,
            this.combos,
        ];
        for (const child of children) box.append(child);
        const view = new Adw.ToolbarView({
            content: new Gtk.ScrolledWindow({
                hscrollbarPolicy: Gtk.PolicyType.NEVER,
                child: new Adw.Clamp({ maximumSize: 560, child: box }),
            }),
        });
        view.add_top_bar(new Adw.HeaderBar());
        view.add_top_bar(this.notice);
        this.set_child(view);

        this.release = bus.subscribe(() => this.tick());
        this.showChoice();
    }

    /** Shows the notes of a combination and waits for the person to start. */
    prepare(combo: Combo, reason = ''): void {
        this.run = undefined;
        this.notice.set_title(reason);
        this.notice.set_revealed(reason !== '');
        const keys = [...new Set(combo.steps.flatMap(({ hold }) => hold))];
        this.show_({
            title: combo.name(),
            text: [...combo.notes(), this.goalText(combo)].join('\n'),
            primary: _('Start'),
            action: () => this.start(combo),
        });
        this.drawing.show_device(this.profile, keys);
    }

    private goalText(combo: Combo): string {
        return combo.goal === undefined
            ? _('The steps run on a timer. Look at the drawing for the keys.')
            : _('The steps run on a timer, and this window tells you when the device has answered.');
    }

    private showChoice(): void {
        this.run = undefined;
        this.notice.set_revealed(false);
        this.title_.set_visible(false);
        this.text.set_visible(false);
        this.count.set_visible(false);
        this.primary.set_visible(false);
        this.cancel.set_visible(false);
        this.combos.set_visible(true);
        this.drawing.show_device(this.profile);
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
                this.drawing.show_device(this.profile, step.hold);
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
        this.drawing.show_device(this.profile);
    }

    private show_(view: {
        title: string;
        text: string;
        count?: string;
        primary?: string;
        action?: () => void;
    }): void {
        this.combos.set_visible(false);
        this.title_.set_visible(true);
        this.title_.set_label(view.title);
        this.text.set_visible(true);
        if (this.text.get_label() !== view.text) this.text.set_label(view.text);
        this.count.set_visible(view.count !== undefined);
        this.count.set_label(view.count ?? '');
        this.primary.set_visible(view.primary !== undefined);
        this.primary.set_label(view.primary ?? '');
        this.onPrimary = view.action ?? (() => {});
        this.cancel.set_visible(true);
    }

    private keysOf(combo: Combo): string {
        const last = [...combo.steps].reverse().find(({ hold }) => hold.length > 0);
        return (last?.hold ?? []).map(keyName).join(' + ');
    }
}
