// What the pages about systems share: the shell, and what a page has to let go of.

import Adw from 'gi://Adw?version=1';
import GObject from 'gi://GObject?version=2.0';

import type { Shell } from '../shell.js';

/**
 * It has no template on purpose. GJS looks a template up through the JavaScript class, so a subclass
 * would get the one of its base, and GTK refuses a template that names another class. Each page
 * therefore has a whole template, with the same frame: a header, one column, the step at the thumb.
 */
export class BenchPage extends Adw.NavigationPage {
    static {
        GObject.registerClass({ GTypeName: 'PhoneBenchPage' }, this);
    }

    protected readonly shell: Shell;
    private readonly releases: (() => void)[] = [];
    protected released = false;

    constructor(shell: Shell) {
        super();
        this.shell = shell;
    }

    /** Runs when the page goes away. */
    protected keep(release: () => void): void {
        this.releases.push(release);
    }

    release(): void {
        this.released = true;
        for (const release of this.releases.splice(0)) release();
    }
}
