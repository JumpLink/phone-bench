// The badge with its meaning, as a card.

import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

import type { Evidence } from '@phone-bench/core';

import { EvidenceBadge } from './evidence-badge.js';
import Template, { GTypeName, InternalChildren } from './evidence-card.blp';
import type { Children } from './evidence-card.blp';
import { textProperty } from './property.js';

GObject.type_ensure(EvidenceBadge.$gtype);

export interface EvidenceCard extends Children {
    _badge: EvidenceBadge;
}
export class EvidenceCard extends Gtk.Box {
    static {
        GObject.registerClass(
            { GTypeName, Template, InternalChildren, Properties: { hint: textProperty('hint') } },
            this,
        );
    }

    declare hint: string;

    showEvidence(evidence: Evidence, hint: string): void {
        this._badge.showEvidence(evidence);
        this.hint = hint;
    }
}
