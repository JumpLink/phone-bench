// The parts the pages about systems are made of.

import Adw from 'gi://Adw?version=1';
import type GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango?version=1.0';

import { _, evidenceHint, evidenceName } from '@phone-bench/core';
import type { Evidence } from '@phone-bench/core';

import { escaped } from '../text.js';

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

export function column(children: readonly Gtk.Widget[], spacing = 24): Gtk.Box {
    const box = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing,
        marginTop: 12,
        marginBottom: 24,
        marginStart: 12,
        marginEnd: 12,
    });
    for (const child of children) box.append(child);
    return box;
}

export function scrolled(child: Gtk.Widget): Gtk.ScrolledWindow {
    return new Gtk.ScrolledWindow({
        hscrollbarPolicy: Gtk.PolicyType.NEVER,
        vexpand: true,
        child: new Adw.Clamp({ maximumSize: 600, child }),
    });
}

export function group(
    title: string,
    children: readonly Gtk.Widget[] = [],
    description = '',
): Adw.PreferencesGroup {
    const made = new Adw.PreferencesGroup({ title: escaped(title), description: escaped(description) });
    for (const child of children) made.add(child);
    return made;
}

/** A row that only says something. */
export function infoRow(title: string, subtitle = '', iconName?: string): Adw.ActionRow {
    const row = new Adw.ActionRow({ useMarkup: false, title, subtitle });
    if (iconName !== undefined) row.add_prefix(icon(iconName));
    return row;
}

/** A row that leads to another page. */
export function linkRow(
    title: string,
    subtitle: string,
    action: () => void,
    iconName?: string,
): Adw.ActionRow {
    const row = infoRow(title, subtitle, iconName);
    row.set_activatable(true);
    row.add_suffix(icon('go-next-symbolic'));
    row.connect('activated', action);
    return row;
}

/** The row that leads to the drawing with the keys. */
export const keysRow = (action: () => void): Adw.ActionRow =>
    linkRow(
        _('Key guide'),
        _('Which keys to hold for the bootloader and the recovery'),
        action,
        'input-keyboard-symbolic',
    );

/** The text next to an icon says the same, so a screen reader skips the icon. */
export const icon = (iconName: string): Gtk.Image =>
    new Gtk.Image({ iconName, accessibleRole: Gtk.AccessibleRole.PRESENTATION });

export function pill(label: string, action: () => void, style?: string): Gtk.Button {
    // A long label wraps on a narrow window; a button alone would set the width of the window.
    const text = new Gtk.Label({ label, wrap: true, justify: Gtk.Justification.CENTER });
    const button = new Gtk.Button({ child: text, halign: Gtk.Align.CENTER });
    button.add_css_class('pill');
    if (style !== undefined) button.add_css_class(style);
    button.connect('clicked', action);
    return button;
}

export function pills(...buttons: readonly Gtk.Widget[]): Adw.WrapBox {
    const box = new Adw.WrapBox({ childSpacing: 12, lineSpacing: 12, align: 0.5 });
    for (const button of buttons) box.append(button);
    return box;
}

export function paragraph(label: string, ...styles: readonly string[]): Gtk.Label {
    const text = new Gtk.Label({ label, wrap: true, xalign: 0 });
    for (const style of styles) text.add_css_class(style);
    return text;
}

const EVIDENCE_ICON = {
    untested: 'dialog-warning-symbolic',
    mixed: 'dialog-question-symbolic',
    failed: 'dialog-error-symbolic',
    worked: 'object-select-symbolic',
} as const;

/** Whether somebody has seen it work: an icon, words and a colour. */
export function evidenceBadge(evidence: Evidence): Gtk.Widget {
    const box = new Gtk.Box({ spacing: 6, halign: Gtk.Align.START, valign: Gtk.Align.CENTER });
    box.append(icon(EVIDENCE_ICON[evidence.kind]));
    box.append(new Gtk.Label({ label: evidenceName(evidence) }));
    box.add_css_class('evidence');
    box.add_css_class(evidence.kind);
    return box;
}

/** The badge with its meaning, as a card. */
export function evidenceCard(evidence: Evidence, hint = evidenceHint(evidence)): Gtk.Widget {
    const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 8 });
    box.add_css_class('card');
    box.add_css_class('notice');
    box.append(evidenceBadge(evidence));
    box.append(paragraph(hint));
    return box;
}

export function loading(text: string): Gtk.Widget {
    const page = new Adw.StatusPage({ title: text, paintable: null });
    page.set_child(new Adw.Spinner({ widthRequest: 32, heightRequest: 32, halign: Gtk.Align.CENTER }));
    page.add_css_class('compact');
    return page;
}

/**
 * A picture with a title and a sentence, alone on a page or on top of a column.
 *
 * It is no `Adw.StatusPage`: that one scrolls by itself, so in a column it
 * asks for too little height and hides its own title.
 */
export function emptyState(iconName: string, title: string, description: string): Gtk.Box {
    const box = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 12,
        valign: Gtk.Align.CENTER,
        marginTop: 24,
        marginBottom: 12,
        marginStart: 12,
        marginEnd: 12,
    });
    const picture = new Gtk.Image({
        iconName,
        pixelSize: 96,
        accessibleRole: Gtk.AccessibleRole.PRESENTATION,
    });
    picture.add_css_class('dim-label');
    box.append(picture);
    const line = (label: string, style: string): void => {
        if (label === '') return;
        const text = new Gtk.Label({ label, wrap: true, justify: Gtk.Justification.CENTER });
        text.add_css_class(style);
        box.append(text);
    };
    line(title, 'title-2');
    line(description, 'body');
    return box;
}

/** Text in a frame that the person can select but not change. */
export function reportView(label: string): { widget: Gtk.Widget; show: (text: string) => void } {
    const attributes = new Pango.AttrList();
    // The person reads the exact text: a hyphen at a line break would look like a part of it.
    attributes.insert(Pango.attr_insert_hyphens_new(false));
    const view = new Gtk.Label({
        attributes,
        selectable: true,
        wrap: true,
        wrapMode: Pango.WrapMode.WORD_CHAR,
        xalign: 0,
        hexpand: true,
    });
    view.add_css_class('monospace');
    view.update_property([Gtk.AccessibleProperty.DESCRIPTION], [label] as unknown as GObject.Value[]);
    const frame = new Gtk.Box();
    frame.add_css_class('card');
    frame.add_css_class('notice');
    frame.append(view);
    return { widget: frame, show: (text) => view.set_label(text) };
}
