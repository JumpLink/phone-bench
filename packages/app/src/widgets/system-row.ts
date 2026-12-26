// One system in the list of a phone.

import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

import { _, evidenceName, fmt } from '@phone-bench/core';
import type { Offer } from '@phone-bench/core';

import { EvidenceBadge } from './evidence-badge.js';
import { speak } from './parts.js';
import Template, { GTypeName, InternalChildren } from './system-row.blp';
import type { Children } from './system-row.blp';

GObject.type_ensure(EvidenceBadge.$gtype);

export interface SystemRow extends Children {
    _badge: EvidenceBadge;
}
export class SystemRow extends Gtk.ListBoxRow {
    static {
        GObject.registerClass({ GTypeName, Template, InternalChildren }, this);
    }

    constructor({ system, evidence, support }: Offer) {
        super();
        const how =
            support === 'automatic'
                ? _('Phone Bench can install it.')
                : system.installer === undefined
                  ? _('You install it with the guide of the project.')
                  : fmt(_('You install it with {installer}.'), { installer: system.installer.name });
        this._name.set_label(system.name);
        this._badge.showEvidence(evidence);
        this._summary.set_label(system.summary());
        this._how.set_label(how);
        speak(this, [system.name, evidenceName(evidence), system.summary(), how].join('. '));
    }
}
