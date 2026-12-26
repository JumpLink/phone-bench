// Text in a frame that the person can select but not change.

import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

import { textProperty } from './property.js';
import Template, { GTypeName, InternalChildren } from './report-view.blp';
import type { Children } from './report-view.blp';

export interface ReportView extends Children {}
export class ReportView extends Gtk.Box {
    static {
        GObject.registerClass(
            {
                GTypeName,
                Template,
                InternalChildren,
                Properties: { text: textProperty('text'), caption: textProperty('caption') },
            },
            this,
        );
    }

    declare text: string;
    /** What a screen reader says about the text. */
    declare caption: string;

    constructor(properties: Partial<Gtk.Box.ConstructorProps> = {}) {
        super(properties);
        this.connect('notify::caption', () =>
            this._view.update_property([Gtk.AccessibleProperty.DESCRIPTION], [
                this.caption,
            ] as unknown as GObject.Value[]),
        );
    }
}
