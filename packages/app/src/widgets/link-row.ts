// A row that leads to another page, or with another `end-icon` to the browser.

import Adw from 'gi://Adw?version=1';
import GObject from 'gi://GObject?version=2.0';

import Template, { GTypeName } from './link-row.blp';
import { textProperty } from './property.js';

export class LinkRow extends Adw.ActionRow {
    static {
        GObject.registerClass(
            {
                GTypeName,
                Template,
                Properties: { 'end-icon': textProperty('end-icon', 'go-next-symbolic') },
            },
            this,
        );
    }

    declare endIcon: string;
}
