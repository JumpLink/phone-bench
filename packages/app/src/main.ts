// The app's entry point. A bundle of its own, not a subcommand: importing Adw
// opens the display, and the CLI has to work without one.

import './i18n-init.js';

import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import { AdwaitaApp, runApplication } from '@gjsify/adwaita-app';

import { InstallError, PHONE_MODELS, PROVIDERS, _, fmt } from '@phone-bench/core';
import { SYSFS_USB, listUsb, portLease, realSystems, unlockByCall, withLease } from '@phone-bench/host';

import { BusWatcher } from './bus-watcher.js';
import { APP_ID, APP_NAME, APP_VERSION } from './constants.js';
import { demoBench } from './demo-systems.js';
import { PhoneWatcher } from './phone-watcher.js';
import { UNLOCKABLE } from './phone-view.js';
import { guideRequest, requestFromArgs } from './request.js';
import type { GuideRequest } from './request.js';
import type { Bench, DetectedPhone, UnlockResult } from './systems-api.js';
import { CSS } from './widgets/parts.js';
import { MainWindow } from './window.js';

/** Holds the port, so that the page of the phone does not talk to it meanwhile. */
function unlockPhone({ port, facts, match }: DetectedPhone): Promise<UnlockResult> {
    // Without it the call would take whatever phone is there.
    if (facts.serial === undefined) throw new InstallError(_('the phone does not say its serial number'));
    const call = {
        serial: facts.serial,
        ...(match.kind === 'exact' && { product: UNLOCKABLE[match.model.codename] }),
    };
    return withLease(portLease(port), 'phone-bench app: unlock', async () => {
        const plan = await unlockByCall(call);
        const here = listUsb(SYSFS_USB).some(({ name, serial }) => name === port && serial === facts.serial);
        if (plan.serial !== facts.serial || !here) {
            throw new InstallError(_('another phone is on the cable now; the bench does not write to it'));
        }
        const record = await unlockByCall({ ...call, confirm: String(plan.confirm) });
        const text = [record.next, record.description, record.hint, record.note].filter(Boolean).join(' ');
        return { unlocked: record.unlocked === true, text };
    });
}

const REAL_BENCH: Bench = {
    backend: realSystems(),
    models: PHONE_MODELS,
    systems: PROVIDERS.map(({ info }) => info),
    unlock: unlockPhone,
    demo: false,
};

async function main(args: readonly string[]): Promise<number> {
    let request: GuideRequest | undefined;
    try {
        request = requestFromArgs(args);
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        return 2;
    }

    // Another directory plays a USB bus without a device, for a demo or a screenshot.
    const played = GLib.getenv('PHONE_BENCH_SYSFS_USB');
    // PHONE_BENCH_DEMO=1 plays the phones and their installs; the devices of the person stay out of it.
    const demo = GLib.getenv('PHONE_BENCH_DEMO') === '1';
    const bench = demo ? demoBench() : REAL_BENCH;
    const bus = new BusWatcher(() => (demo && played === null ? [] : listUsb(played ?? SYSFS_USB)));
    const phones = new PhoneWatcher(bench.backend, bus);
    let window: MainWindow | undefined;
    const app = new AdwaitaApp({
        applicationId: APP_ID,
        about: {
            applicationName: APP_NAME,
            applicationIcon: APP_ID,
            developerName: 'JumpLink',
            version: APP_VERSION,
            website: 'https://github.com/JumpLink/phone-bench',
            license: 'AGPL-3.0-or-later',
            comments: _(
                'Shows which mode a phone or console is in, which keys lead to another one, and which systems a phone can get.',
            ),
        },
        css: CSS,
        // The own action below: this one would end the app in the middle of an install.
        quitAction: false,
        argv: [APP_ID],
        createWindow: (application) => {
            bus.start();
            window = new MainWindow(application, bus, bench, phones);
            return window;
        },
    });

    const quit = new Gio.SimpleAction({ name: 'quit' });
    quit.connect('activate', () => (window === undefined ? app.quit() : window.close()));
    app.add_action(quit);
    app.set_accels_for_action('app.quit', ['<primary>q']);

    // `guide(device, combo, reason)`: the same request from a second start or over D-Bus.
    const guide = new Gio.SimpleAction({ name: 'guide', parameterType: new GLib.VariantType('(sss)') });
    guide.connect('activate', (_action, parameter) => {
        if (parameter === null) return;
        const [device, combo, reason] = parameter.deepUnpack() as [string, string, string];
        app.activate();
        try {
            const wanted = guideRequest(device, combo, reason);
            window?.openDevice(wanted.profile, wanted);
        } catch (error) {
            console.warn(error instanceof Error ? error.message : String(error));
            return;
        }
        window?.present();
        if (window?.is_active === false) notify(device, reason);
    });
    app.add_action(guide);

    function notify(device: string, reason: string): void {
        const note = new Gio.Notification();
        note.set_title(_('Your hands are needed'));
        note.set_body(reason !== '' ? reason : fmt(_('Open the key guide for {device}.'), { device }));
        app.send_notification('guide', note);
    }

    if (request !== undefined) {
        const { profile, combo, reason } = request;
        const parameter = new GLib.Variant('(sss)', [profile.id, combo.id, reason]);
        app.register(null);
        app.activate_action('guide', parameter);
        if (app.get_is_remote()) {
            app.get_dbus_connection()?.flush_sync(null);
            return 0;
        }
    }
    const status = await runApplication(app, [APP_ID]);
    bus.stop();
    return status;
}

process.exit(await main(process.argv.slice(2)));
