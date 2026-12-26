// The row that leads to the drawing with the keys.

import Adw from 'gi://Adw?version=1';
import GObject from 'gi://GObject?version=2.0';

import Template, { GTypeName } from './keys-row.blp';

export class KeysRow extends Adw.ActionRow {
    static {
        GObject.registerClass({ GTypeName, Template }, this);
    }
}
