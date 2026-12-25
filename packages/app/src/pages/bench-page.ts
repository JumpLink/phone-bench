// The frame of a page about systems: a header, one column, the step at the thumb, and what it has to let go of.

import Adw from 'gi://Adw?version=1';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

import type { Shell } from '../shell.js';
import { column, scrolled } from '../widgets/parts.js';

export class BenchPage extends Adw.NavigationPage {
    static {
        GObject.registerClass({ GTypeName: 'PhoneBenchPage' }, this);
    }

    protected readonly shell: Shell;
    protected readonly header = new Adw.HeaderBar();
    protected readonly view = new Adw.ToolbarView();
    /** What starts something: always in reach at the lower edge, however long the page is. */
    private readonly thumb = new Adw.Clamp({ maximumSize: 600, visible: false });
    private readonly releases: (() => void)[] = [];
    protected released = false;

    constructor(shell: Shell, title: string) {
        super({ title });
        this.shell = shell;
        this.view.add_top_bar(this.header);
        this.view.add_bottom_bar(this.thumb);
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

    /** The step at the lower edge; without children the edge is gone. */
    protected showStep(...children: readonly Gtk.Widget[]): void {
        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 6,
            marginTop: 6,
            marginBottom: 12,
            marginStart: 12,
            marginEnd: 12,
        });
        for (const child of children) box.append(child);
        this.thumb.set_child(box);
        this.thumb.set_visible(children.length > 0);
    }

    /** A step that comes and goes by itself, like the buttons of a run. */
    protected showChangingStep(child: Gtk.Widget): void {
        this.showStep(child);
        const update = (): void => this.thumb.set_visible(child.get_visible());
        child.connect('notify::visible', update);
        update();
    }

    protected showColumn(...children: readonly Gtk.Widget[]): void {
        this.view.set_content(scrolled(column(children)));
    }
}
