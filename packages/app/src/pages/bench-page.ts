// The frame of a page about systems: a header, one column, and what it has to let go of.

import Adw from 'gi://Adw?version=1';
import GObject from 'gi://GObject?version=2.0';
import type Gtk from 'gi://Gtk?version=4.0';

import type { Shell } from '../shell.js';
import { column, scrolled } from '../widgets/parts.js';

export class BenchPage extends Adw.NavigationPage {
    static {
        GObject.registerClass({ GTypeName: 'PhoneBenchPage' }, this);
    }

    protected readonly shell: Shell;
    protected readonly header = new Adw.HeaderBar();
    protected readonly view = new Adw.ToolbarView();
    private readonly releases: (() => void)[] = [];
    protected released = false;

    constructor(shell: Shell, title: string) {
        super({ title });
        this.shell = shell;
        this.view.add_top_bar(this.header);
        this.set_child(this.view);
    }

    /** Runs when the page goes away. */
    protected keep(release: () => void): void {
        this.releases.push(release);
    }

    release(): void {
        this.released = true;
        for (const release of this.releases.splice(0)) release();
    }

    protected showColumn(...children: readonly Gtk.Widget[]): void {
        this.view.set_content(scrolled(column(children)));
    }
}
