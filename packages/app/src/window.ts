// The window: what is attached on the left, one device on the right.

import Adw from 'gi://Adw?version=1';
import GObject from 'gi://GObject?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import { confirmDialog, errorDialog } from '@gjsify/adwaita-app';

import {
    PROFILES,
    _,
    findCombo,
    findProfile,
    fmt,
    modeHint,
    modeName,
    usbIdText,
    usbMode,
} from '@phone-bench/core';
import type { DeviceProfile, UsbMode } from '@phone-bench/core';
import type { BusDevice } from '@phone-bench/host';

import type { BusWatcher } from './bus-watcher.js';
import { GuidePage } from './guide-page.js';
import type { InstallRun } from './install-run.js';
import { PhonePage } from './pages/phone-page.js';
import { RunsPage } from './pages/runs-page.js';
import { SearchPage } from './pages/search-page.js';
import type { PhoneWatcher } from './phone-watcher.js';
import { phoneLine } from './phone-view.js';
import type { GuideRequest } from './request.js';
import type { Shell, ShellPage } from './shell.js';
import type { Bench, DetectedPhone } from './systems-api.js';
import { errorText, modelName } from './text.js';
import './widgets/empty-state.js';
import { Rows, infoRow, linkRow } from './widgets/parts.js';
import Template, { GTypeName, InternalChildren } from './window.blp';
import type { Children } from './window.blp';

export interface MainWindow extends Children {}
export class MainWindow extends Adw.ApplicationWindow {
    static {
        GObject.registerClass({ GTypeName, Template, InternalChildren }, this);
    }

    private readonly bus: BusWatcher;
    private readonly shell: Shell;
    private readonly attached = new Rows(this._attached);
    private readonly releases: readonly (() => void)[];
    private shown: string | undefined;
    private run: InstallRun | undefined;
    /** Something other than an install writes to a phone. */
    private writing = false;

    constructor(app: Adw.Application, bus: BusWatcher, bench: Bench, phones: PhoneWatcher) {
        super({ application: app });
        this.bus = bus;
        this.shell = {
            bench,
            phones,
            push: (page) => this.push(page),
            pushGuide: (profile, combo) => this.push(this.guide(profile, combo)),
            install: (run) => this.install(run),
            occupy: (reason, work) => this.occupy(reason, work),
            open: (url) => this.openUrl(url),
            toast: (text) => this._toasts.add_toast(new Adw.Toast({ title: text, useMarkup: false })),
        };

        this._demo.set_visible(bench.demo);
        for (const profile of PROFILES) {
            this._guides.add(linkRow(profile.name, '', () => this.openDevice(profile)));
        }
        this.releases = [
            bus.subscribe(() => this.showAttached()),
            phones.subscribe(() => this.showAttached()),
        ];
        this.showAttached();
    }

    protected onFindPhone(): void {
        this.openPage(new SearchPage(this.shell));
    }

    protected onAllPhones(): void {
        this.openPage(new SearchPage(this.shell, 'keys'));
    }

    protected onPastInstalls(): void {
        this.openPage(new RunsPage(this.shell));
    }

    protected onPopped(_view: Adw.NavigationView, page: ShellPage): void {
        page.release?.();
    }

    /** True keeps the window open. */
    protected onCloseRequest(): boolean {
        if (this.run?.active === true) {
            void this.askToClose(this.run);
            return true;
        }
        if (this.writing) {
            void this.sayBusy(_('The bench is still working'));
            return true;
        }
        for (const release of this.releases) release();
        this.releasePages();
        return false;
    }

    /** Shows one device; with a request, its combination is ready to start. */
    openDevice(profile: DeviceProfile, request?: GuideRequest): void {
        const page = this.guide(profile, request?.combo.id, request?.reason);
        // An install that runs keeps its page; the guide goes on top of it.
        if (this.run?.active === true) this.push(page);
        else this.openPage(page);
    }

    private guide(profile: DeviceProfile, comboId?: string, reason?: string): GuidePage {
        const page = new GuidePage(this.bus, profile);
        const combo = comboId === undefined ? undefined : findCombo(profile, comboId);
        if (combo !== undefined) page.prepare(combo, reason);
        return page;
    }

    private push(page: ShellPage): void {
        // The focus can stay on the button that is now hidden; Escape would not reach the new page.
        const shown = page.connect('shown', () => {
            page.disconnect(shown);
            const focus = this.get_focus();
            if (focus === null || !focus.is_ancestor(page)) page.child_focus(Gtk.DirectionType.TAB_FORWARD);
        });
        this._pages.push(page);
    }

    /** Replaces everything on the right. */
    private openPage(page: ShellPage): void {
        this.releasePages();
        this._pages.replace([page]);
        this._split.set_show_content(true);
    }

    private releasePages(): void {
        const stack = this._pages.get_navigation_stack();
        for (let at = 0; at < stack.get_n_items(); at++) (stack.get_item(at) as ShellPage).release?.();
    }

    private install(run: InstallRun): void {
        this.run = run;
        const free = this.hold(_('A system is being installed on a phone'));
        let hands: number | undefined;
        const release = run.subscribe(({ person }) => {
            if (person?.index === hands) return;
            hands = person?.index;
            if (person !== undefined) this.notify_(_('Your hands are needed'), person.text);
        });
        void run.start().then(() => {
            release();
            free();
            const { phase } = run.state;
            if (phase === 'cancelled') return;
            this.notify_(
                phase === 'done' ? _('The install is finished') : _('The install failed'),
                modelName(run.plan.model),
            );
        });
    }

    /** Keeps the computer awake, the phones to the one that works, and the page open. Returns what ends it. */
    private hold(reason: string): () => void {
        const app = this.get_application();
        const { phones } = this.shell;
        const flags = Gtk.ApplicationInhibitFlags.LOGOUT | Gtk.ApplicationInhibitFlags.SUSPEND;
        const cookie = app?.inhibit(this, flags, reason) ?? 0;
        phones.pause();
        this.lock(true);
        return () => {
            if (cookie !== 0) app?.uninhibit(cookie);
            phones.resume();
            this.lock(false);
        };
    }

    private async occupy<T>(reason: string, work: () => Promise<T>): Promise<T> {
        const free = this.hold(reason);
        this.writing = true;
        try {
            return await work();
        } finally {
            this.writing = false;
            free();
        }
    }

    /** While an install runs nothing may lead away from its page. */
    private lock(locked: boolean): void {
        this._lists.set_sensitive(!locked);
        this._busy.set_revealed(locked);
        this._detail.set_can_pop(!locked);
    }

    /** Only when the person looks at something else. */
    private notify_(title: string, body: string): void {
        if (this.is_active) return;
        const note = new Gio.Notification();
        note.set_title(title);
        note.set_body(body);
        this.get_application()?.send_notification('install', note);
    }

    private async sayBusy(title: string): Promise<void> {
        await errorDialog(
            this,
            title,
            _(
                'The bench is writing to the phone. If the window closes now, the phone is left half-written and may not start. You can close the window when this has ended.',
            ),
            _('Keep it open'),
        );
    }

    private async askToClose(run: InstallRun): Promise<void> {
        if (run.state.touched) {
            await this.sayBusy(_('The install is still running'));
            return;
        }
        const stop = await confirmDialog(this, {
            heading: _('Cancel the install?'),
            body: _('Nothing is written to the phone yet.'),
            confirmLabel: _('Cancel the install'),
            cancelLabel: _('Go on'),
            destructive: true,
            defaultResponse: 'cancel',
        });
        if (!stop) return;
        // The run may have moved on while the dialog was open; then it stays, and so does the window.
        run.cancel();
    }

    private openUrl(url: string): void {
        if (this.shell.bench.demo) {
            this.shell.toast(_('Demo: the browser stays closed.'));
            return;
        }
        const launcher = new Gtk.UriLauncher({ uri: url });
        launcher.launch(this, null, (_source, result) => {
            try {
                launcher.launch_finish(result);
            } catch (error) {
                void errorDialog(this, _('The browser could not be opened'), errorText(error), _('Close'));
            }
        });
    }

    private showAttached(): void {
        const { phones, error, computer } = this.shell.phones;
        // A phone the bench can read has its own row; the bus says less about it.
        const others = this.bus.devices.flatMap((device) => {
            const mode = usbMode(device);
            return mode === undefined || this.shell.phones.at(device.name) !== undefined
                ? []
                : [{ device, mode }];
        });
        // The watcher calls on every beat; rebuilding the rows would drop the focus each time.
        const signature = JSON.stringify([
            phones.map((phone) => [phone.port, phoneLine(phone)]),
            others.map(({ device }) => `${device.name}/${device.address}`),
            error,
            computer.cable,
        ]);
        if (signature === this.shown) return;
        this.shown = signature;
        const rows: Gtk.Widget[] = [
            ...phones.map((phone) => this.phoneRow(phone)),
            ...others.map(({ device, mode }) => this.deviceRow(device, mode)),
        ];
        if (error !== undefined) {
            rows.push(infoRow(_('The phones could not be read'), error, 'dialog-warning-symbolic'));
        }
        if (rows.length === 0) {
            rows.push(
                infoRow(_('No known device'), computer.cable ?? _('Connect a phone or a console by USB.')),
            );
        }
        this.attached.show(rows);
    }

    private phoneRow(phone: DetectedPhone): Gtk.Widget {
        const { title, subtitle } = phoneLine(phone);
        return linkRow(
            title,
            subtitle,
            () => this.openPage(new PhonePage(this.shell, phone.port)),
            phone.problem === undefined ? 'phone-symbolic' : 'dialog-warning-symbolic',
        );
    }

    private deviceRow(device: BusDevice, mode: UsbMode): Gtk.Widget {
        const profile = mode.profile === undefined ? undefined : findProfile(mode.profile);
        const row = infoRow(
            profile === undefined ? modeName(mode.id) : `${profile.name}: ${modeName(mode.id)}`,
            `${modeHint(mode.id)}\n${fmt(_('USB {id} on port {port}'), {
                id: usbIdText(device),
                port: device.name,
            })}`,
        );
        if (profile !== undefined) {
            row.set_activatable(true);
            row.connect('activated', () => this.openDevice(profile));
        }
        return row;
    }
}
