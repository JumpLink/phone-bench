// A round button with a text that wraps.

import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

import Template, { GTypeName } from './pill.blp';
import { textProperty } from './property.js';

export class Pill extends Gtk.Button {
    static {
        GObject.registerClass({ GTypeName, Template, Properties: { text: textProperty('text') } }, this);
    }

    declare text: string;
}
