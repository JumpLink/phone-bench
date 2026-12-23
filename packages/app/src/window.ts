// The window: what is attached on the left, one device on the right.

import Adw from 'gi://Adw?version=1';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

import { PROFILES, _, findProfile, fmt, modeHint, modeName, usbIdText, usbMode } from '@phone-bench/core';
import type { DeviceProfile, UsbMode } from '@phone-bench/core';
import type { BusDevice } from '@phone-bench/host';

import type { BusWatcher } from './bus-watcher.js';
import { APP_NAME } from './constants.js';
import { GuidePage } from './guide-page.js';
import type { GuideRequest } from './request.js';

export class MainWindow extends Adw.ApplicationWindow {
    static {
        GObject.registerClass({ GTypeName: 'PhoneBenchWindow' }, this);
    }

    private readonly bus: BusWatcher;
    private readonly split = new Adw.NavigationSplitView({ minSidebarWidth: 260, maxSidebarWidth: 340 });
    private readonly attached = new Adw.PreferencesGroup({ title: _('Connected') });
    private rows: Gtk.Widget[] = [];
    private shown: string | undefined;
    private page: GuidePage | undefined;

    constructor(app: Adw.Application, bus: BusWatcher) {
        super({
            application: app,
            title: APP_NAME,
            defaultWidth: 900,
            defaultHeight: 680,
            widthRequest: 360,
            heightRequest: 420,
        });
        this.bus = bus;

        const devices = new Adw.PreferencesGroup({ title: _('Devices') });
        for (const profile of PROFILES) {
            const row = new Adw.ActionRow({ title: profile.name, activatable: true, useMarkup: false });
            row.add_suffix(new Gtk.Image({ iconName: 'go-next-symbolic' }));
            row.connect('activated', () => this.openDevice(profile));
            devices.add(row);
        }
        const list = new Adw.PreferencesPage();
        list.add(this.attached);
        list.add(devices);
        const sidebar = new Adw.ToolbarView({ content: list });
        sidebar.add_top_bar(new Adw.HeaderBar());
        this.split.set_sidebar(new Adw.NavigationPage({ title: APP_NAME, child: sidebar }));
        this.split.set_content(this.emptyPage());
        this.set_content(this.split);

        const narrow = Adw.Breakpoint.new(Adw.BreakpointCondition.parse('max-width: 640sp'));
        narrow.add_setter(this.split, 'collapsed', true as unknown as GObject.Value);
        this.add_breakpoint(narrow);

        const release = bus.subscribe((found) => this.showBus(found));
        this.connect('close-request', () => {
            release();
            this.page?.release();
            return false;
        });
        this.showBus(bus.devices);
    }

    /** Shows one device; with a request, its combination is ready to start. */
    openDevice(profile: DeviceProfile, request?: GuideRequest): void {
        this.page?.release();
        this.page = new GuidePage(this.bus, profile);
        this.split.set_content(this.page);
        this.split.set_show_content(true);
        if (request !== undefined) this.page.prepare(request.combo, request.reason);
    }

    private emptyPage(): Adw.NavigationPage {
        const view = new Adw.ToolbarView({
            content: new Adw.StatusPage({
                iconName: 'phone-symbolic',
                title: _('Choose a device'),
                description: _('You see its keys and the combinations for each mode.'),
            }),
        });
        view.add_top_bar(new Adw.HeaderBar());
        return new Adw.NavigationPage({ title: APP_NAME, child: view });
    }

    private showBus(found: readonly BusDevice[]): void {
        const known = found.flatMap((device) => {
            const mode = usbMode(device);
            return mode === undefined ? [] : [{ device, mode }];
        });
        // The watcher calls on every beat; rebuilding the rows would drop the focus each time.
        const signature = known.map(({ device }) => `${device.name}/${device.address}`).join();
        if (signature === this.shown) return;
        this.shown = signature;
        for (const row of this.rows) this.attached.remove(row);
        this.rows =
            known.length === 0
                ? [
                      new Adw.ActionRow({
                          title: _('No known device'),
                          subtitle: _('Connect a phone or a console by USB.'),
                      }),
                  ]
                : known.map(({ device, mode }) => this.deviceRow(device, mode));
        for (const row of this.rows) this.attached.add(row);
    }

    private deviceRow(device: BusDevice, mode: UsbMode): Gtk.Widget {
        const profile = mode.profile === undefined ? undefined : findProfile(mode.profile);
        const row = new Adw.ActionRow({
            useMarkup: false,
            title: profile === undefined ? modeName(mode.id) : `${profile.name}: ${modeName(mode.id)}`,
            subtitle: `${modeHint(mode.id)}\n${fmt(_('USB {id} on port {port}'), {
                id: usbIdText(device),
                port: device.name,
            })}`,
        });
        if (profile !== undefined) {
            row.set_activatable(true);
            row.connect('activated', () => this.openDevice(profile));
        }
        return row;
    }
}
