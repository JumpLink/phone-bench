// What the pages make from data: rows, and the lists they stand in.

import Adw from 'gi://Adw?version=1';
import type GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

import { LinkRow } from './link-row.js';

/** Colours only repeat what the icon and the words say. */
export const CSS = `
.evidence { padding: 3px 9px; border-radius: 99px; font-weight: bold; font-size: smaller; }
.evidence.untested, .evidence.mixed {
    color: var(--warning-color);
    background: color-mix(in srgb, var(--warning-bg-color) 18%, transparent);
}
.evidence.untested { box-shadow: inset 0 0 0 1px currentColor; }
.evidence.failed {
    color: var(--error-color);
    background: color-mix(in srgb, var(--error-bg-color) 15%, transparent);
}
.evidence.worked {
    color: var(--success-color);
    background: color-mix(in srgb, var(--success-bg-color) 18%, transparent);
}
.notice { padding: 12px; }
textview.report, textview.report text { background: transparent; }
`;

/** The name a screen reader says. */
export function speak(widget: Gtk.Widget, label: string): void {
    widget.update_property([Gtk.AccessibleProperty.LABEL], [label] as unknown as GObject.Value[]);
}

/** The text next to an icon says the same, so a screen reader skips the icon. */
export const icon = (iconName: string): Gtk.Image =>
    new Gtk.Image({ iconName, accessibleRole: Gtk.AccessibleRole.PRESENTATION });

/** A row that only says something. */
export function infoRow(title: string, subtitle = '', iconName?: string): Adw.ActionRow {
    const row = new Adw.ActionRow({ useMarkup: false, title, subtitle });
    if (iconName !== undefined) row.add_prefix(icon(iconName));
    return row;
}

/** A row that leads to another page. */
export function linkRow(title: string, subtitle: string, action: () => void, iconName?: string): LinkRow {
    const row = new LinkRow({ title, subtitle });
    if (iconName !== undefined) row.add_prefix(icon(iconName));
    row.connect('activated', action);
    return row;
}

/** The rows of a group that come from data. The rows of its template stay above them. */
export class Rows {
    private readonly group: Adw.PreferencesGroup;
    private shown: readonly Gtk.Widget[] = [];

    constructor(group: Adw.PreferencesGroup) {
        this.group = group;
    }

    show(rows: readonly Gtk.Widget[]): void {
        for (const row of this.shown) this.group.remove(row);
        for (const row of rows) this.group.add(row);
        this.shown = rows;
    }
}
