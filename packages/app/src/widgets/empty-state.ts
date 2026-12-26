// A picture with a title and a sentence, alone on a page or on top of a column.

import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

import Template, { GTypeName, InternalChildren } from './empty-state.blp';
import type { Children } from './empty-state.blp';
import { textProperty } from './property.js';

export interface EmptyState extends Children {}
export class EmptyState extends Gtk.Box {
    static {
        GObject.registerClass(
            {
                GTypeName,
                Template,
                InternalChildren,
                Properties: {
                    'icon-name': textProperty('icon-name'),
                    title: textProperty('title'),
                    description: textProperty('description'),
                },
            },
            this,
        );
    }

    declare iconName: string;
    declare title: string;
    declare description: string;

    constructor(properties: Partial<Gtk.Box.ConstructorProps> = {}) {
        super(properties);
        const update = (): void => this._text.set_visible(this.description !== '');
        this.connect('notify::description', update);
        update();
    }

    say(iconName: string, title: string, description: string): void {
        this.iconName = iconName;
        this.title = title;
        this.description = description;
    }
}
