// Unlocks the bootloader: a page that works, then says how it went.

import GObject from 'gi://GObject?version=2.0';

import { _ } from '@phone-bench/core';

import type { Shell } from '../shell.js';
import type { DetectedPhone } from '../systems-api.js';
import { errorText, sentence } from '../text.js';
import { EmptyState } from '../widgets/empty-state.js';
import { BenchPage } from './bench-page.js';
import Template, { GTypeName, InternalChildren } from './unlock-page.blp';
import type { Children } from './unlock-page.blp';

GObject.type_ensure(EmptyState.$gtype);

export interface UnlockPage extends Children {
    _result: EmptyState;
}
export class UnlockPage extends BenchPage {
    static {
        GObject.registerClass({ GTypeName, Template, InternalChildren }, this);
    }

    constructor(shell: Shell, phone: DetectedPhone) {
        super(shell);
        void this.work(phone);
    }

    private async work(phone: DetectedPhone): Promise<void> {
        let done = false;
        let text: string;
        try {
            const result = await this.shell.bench.unlock(phone);
            done = result.unlocked;
            text = result.text;
        } catch (error) {
            text = errorText(error);
        }
        if (this.released) return;
        this.set_can_pop(true);
        this._result.say(
            done ? 'object-select-symbolic' : 'dialog-warning-symbolic',
            done ? _('The phone accepted the unlock') : _('The unlock did not work'),
            sentence(text),
        );
        this._states.set_visible_child(this._result);
    }
}
