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
import { APP_NAME } from './constants.js';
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
import { emptyState, group, infoRow, linkRow } from './widgets/parts.js';

export class MainWindow extends Adw.ApplicationWindow {
    static {
        GObject.registerClass({ GTypeName: 'PhoneBenchWindow' }, this);
    }

    private readonly bus: BusWatcher;
    private readonly shell: Shell;
    private readonly split = new Adw.NavigationSplitView({ minSidebarWidth: 260, maxSidebarWidth: 340 });
    private readonly pages = new Adw.NavigationView();
    private readonly detail = new Adw.NavigationPage({ title: APP_NAME, child: this.pages });
    private readonly toasts = new Adw.ToastOverlay();
    private readonly lists: Adw.PreferencesPage;
    private readonly busy = new Adw.Banner({
        title: _('An install is running. The list waits until it ends.'),
    });
    private readonly attached = new Adw.PreferencesGroup({ title: _('Connected') });
    private rows: Gtk.Widget[] = [];
    private shown: string | undefined;
    private run: InstallRun | undefined;

    constructor(app: Adw.Application, bus: BusWatcher, bench: Bench, phones: PhoneWatcher) {
        super({
            application: app,
            title: APP_NAME,
            defaultWidth: 900,
            defaultHeight: 680,
            widthRequest: 360,
            heightRequest: 420,
        });
        this.bus = bus;
        this.shell = {
            bench,
            phones,
            push: (page) => this.push(page),
            pushGuide: (profile, combo) => this.push(this.guide(profile, combo)),
            install: (run) => this.install(run),
            open: (url) => this.openUrl(url),
            toast: (text) => this.toasts.add_toast(new Adw.Toast({ title: text, useMarkup: false })),
        };

        const guides = [
            linkRow(
                _('All phones'),
                _('Find yours and see its keys'),
                () => this.openPage(new SearchPage(this.shell, 'keys')),
                'system-search-symbolic',
            ),
            ...PROFILES.map((profile) => linkRow(profile.name, '', () => this.openDevice(profile))),
        ];
        this.lists = new Adw.PreferencesPage();
        this.lists.add(this.attached);
        this.lists.add(
            group(_('Systems'), [
                linkRow(
                    _('Find a phone'),
                    _('What a phone could get, without a cable'),
                    () => this.openPage(new SearchPage(this.shell)),
                    'system-search-symbolic',
                ),
                linkRow(
                    _('Past installs'),
                    _('Say how one went'),
                    () => this.openPage(new RunsPage(this.shell)),
                    'document-open-recent-symbolic',
                ),
            ]),
        );
        this.lists.add(group(_('Key guides'), guides));
        const sidebar = new Adw.ToolbarView({ content: this.lists });
        sidebar.add_top_bar(new Adw.HeaderBar());
        sidebar.add_top_bar(this.busy);
        this.split.set_sidebar(new Adw.NavigationPage({ title: APP_NAME, child: sidebar }));
        this.pages.add(this.emptyPage());
        this.pages.connect('popped', (_view, page) => (page as ShellPage).release?.());
        this.split.set_content(this.detail);
        this.toasts.set_child(this.split);

        const content = new Adw.ToolbarView({ content: this.toasts });
        if (bench.demo) {
            content.add_top_bar(
                new Adw.Banner({ title: _('Demo: the phones and installs are not real.'), revealed: true }),
            );
        }
        this.set_content(content);

        const narrow = Adw.Breakpoint.new(Adw.BreakpointCondition.parse('max-width: 640sp'));
        narrow.add_setter(this.split, 'collapsed', true as unknown as GObject.Value);
        this.add_breakpoint(narrow);

        const releases = [
            bus.subscribe(() => this.showAttached()),
            phones.subscribe(() => this.showAttached()),
        ];
        this.connect('close-request', () => {
            if (this.run?.active === true) {
                void this.askToClose(this.run);
                return true;
            }
            for (const release of releases) release();
            this.releasePages();
            return false;
        });
        this.showAttached();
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
        this.pages.push(page);
    }

    /** Replaces everything on the right. */
    private openPage(page: ShellPage): void {
        this.releasePages();
        this.pages.replace([page]);
        this.split.set_show_content(true);
    }

    private releasePages(): void {
        const stack = this.pages.get_navigation_stack();
        for (let at = 0; at < stack.get_n_items(); at++) (stack.get_item(at) as ShellPage).release?.();
    }

    private emptyPage(): Adw.NavigationPage {
        const page = emptyState(
            'phone-symbolic',
            _('Choose a phone or a device'),
            _('Connect a phone to see which systems it can get, or open a key guide.'),
        );
        page.remove_css_class('compact');
        const view = new Adw.ToolbarView({ content: page });
        view.add_top_bar(new Adw.HeaderBar());
        return new Adw.NavigationPage({ title: APP_NAME, child: view });
    }

    private install(run: InstallRun): void {
        this.run = run;
        const app = this.get_application();
        const { phones } = this.shell;
        const cookie =
            app?.inhibit(
                this,
                Gtk.ApplicationInhibitFlags.LOGOUT | Gtk.ApplicationInhibitFlags.SUSPEND,
                _('A system is being installed on a phone'),
            ) ?? 0;
        phones.pause();
        this.lock(true);
        let hands: number | undefined;
        const release = run.subscribe(({ person }) => {
            if (person?.index === hands) return;
            hands = person?.index;
            if (person !== undefined) this.notify_(_('Your hands are needed'), person.text);
        });
        void run.start().then(() => {
            release();
            if (cookie !== 0) app?.uninhibit(cookie);
            phones.resume();
            this.lock(false);
            const { phase } = run.state;
            if (phase === 'cancelled') return;
            this.notify_(
                phase === 'done' ? _('The install is finished') : _('The install failed'),
                modelName(run.plan.model),
            );
        });
    }

    /** While an install runs nothing may lead away from its page. */
    private lock(locked: boolean): void {
        this.lists.set_sensitive(!locked);
        this.busy.set_revealed(locked);
        this.detail.set_can_pop(!locked);
    }

    /** Only when the person looks at something else. */
    private notify_(title: string, body: string): void {
        if (this.is_active) return;
        const note = new Gio.Notification();
        note.set_title(title);
        note.set_body(body);
        this.get_application()?.send_notification('install', note);
    }

    private async askToClose(run: InstallRun): Promise<void> {
        if (run.state.touched) {
            await errorDialog(
                this,
                _('The install is still running'),
                _(
                    'The bench is writing to the phone. If the window closes now, the phone is left half-written and may not start. You can close the window when the install has ended.',
                ),
                _('Keep it open'),
            );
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
        for (const row of this.rows) this.attached.remove(row);
        this.rows = [
            ...phones.map((phone) => this.phoneRow(phone)),
            ...others.map(({ device, mode }) => this.deviceRow(device, mode)),
        ];
        if (error !== undefined) {
            this.rows.push(infoRow(_('The phones could not be read'), error, 'dialog-warning-symbolic'));
        }
        if (this.rows.length === 0) {
            this.rows.push(
                infoRow(_('No known device'), computer.cable ?? _('Connect a phone or a console by USB.')),
            );
        }
        for (const row of this.rows) this.attached.add(row);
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
