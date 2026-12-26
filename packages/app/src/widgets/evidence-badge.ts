// Whether somebody has seen it work: an icon, words and a colour.

import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

import { evidenceName } from '@phone-bench/core';
import type { Evidence } from '@phone-bench/core';

import Template, { GTypeName, InternalChildren } from './evidence-badge.blp';
import type { Children } from './evidence-badge.blp';

const PICTURE = {
    untested: 'dialog-warning-symbolic',
    mixed: 'dialog-question-symbolic',
    failed: 'dialog-error-symbolic',
    worked: 'object-select-symbolic',
} as const;

export interface EvidenceBadge extends Children {}
export class EvidenceBadge extends Gtk.Box {
    static {
        GObject.registerClass({ GTypeName, Template, InternalChildren }, this);
    }

    showEvidence(evidence: Evidence): void {
        for (const kind of Object.keys(PICTURE)) this.remove_css_class(kind);
        this.add_css_class(evidence.kind);
        this._picture.set_from_icon_name(PICTURE[evidence.kind]);
        this._name.set_label(evidenceName(evidence));
    }
}
