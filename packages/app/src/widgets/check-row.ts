// One question of the report: yes, no, or not tried.

import Adw from 'gi://Adw?version=1';
import GObject from 'gi://GObject?version=2.0';

import Template, { GTypeName, InternalChildren } from './check-row.blp';
import type { Children } from './check-row.blp';
import { speak } from './parts.js';

export interface CheckRow extends Children {}
export class CheckRow extends Adw.PreferencesRow {
    static {
        GObject.registerClass({ GTypeName, Template, InternalChildren }, this);
    }

    /** `onAnswer` gets undefined for "not tried". */
    constructor(name: string, onAnswer: (works: boolean | undefined) => void) {
        super();
        this._name.set_label(name);
        speak(this._answers, name);
        this._answers.set_active_name('untried');
        this._answers.connect('notify::active-name', () => {
            const answer = this._answers.get_active_name();
            onAnswer(answer === 'untried' ? undefined : answer === 'yes');
        });
    }
}
