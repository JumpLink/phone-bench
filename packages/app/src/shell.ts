// What a page may ask of the window.

import type Adw from 'gi://Adw?version=1';

import type { DeviceProfile } from '@phone-bench/core';

import type { InstallRun } from './install-run.js';
import type { PhoneWatcher } from './phone-watcher.js';
import type { Bench } from './systems-api.js';

/** A page that listens to something. The window calls `release` when the page goes away. */
export interface ShellPage extends Adw.NavigationPage {
    release?(): void;
}

export interface Shell {
    readonly bench: Bench;
    readonly phones: PhoneWatcher;
    push(page: ShellPage): void;
    /** On top of the page that asks; `combo` is ready to start when the device has it. */
    pushGuide(profile: DeviceProfile, combo?: string): void;
    /** Starts the run and keeps the window, the computer and the phone together until it ends. */
    install(run: InstallRun): void;
    /**
     * Keeps the window, the computer and the phones together while something writes to a phone. `reason` is for
     * the desktop, which shows it when the person logs out.
     */
    occupy<T>(reason: string, work: () => Promise<T>): Promise<T>;
    /** Opens a web page in the browser. */
    open(url: string): void;
    toast(text: string): void;
}
