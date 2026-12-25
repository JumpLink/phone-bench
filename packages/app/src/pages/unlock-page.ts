// Unlocks the bootloader: a page that works, then says how it went.

import Adw from 'gi://Adw?version=1';
import GObject from 'gi://GObject?version=2.0';

import { _ } from '@phone-bench/core';

import type { Shell } from '../shell.js';
import type { DetectedPhone } from '../systems-api.js';
import { errorText, sentence } from '../text.js';
import { emptyState } from '../widgets/parts.js';
import { BenchPage } from './bench-page.js';

export class UnlockPage extends BenchPage {
    static {
        GObject.registerClass({ GTypeName: 'PhoneBenchUnlockPage' }, this);
    }

    constructor(shell: Shell, phone: DetectedPhone) {
        super(shell, _('Unlock the bootloader'));
        this.set_can_pop(false);
        this.view.set_content(
            new Adw.StatusPage({
                paintable: new Adw.SpinnerPaintable(),
                title: _('Unlocking the phone…'),
                description: _(
                    'This takes up to two minutes, and the phone restarts. Leave it on the cable and do not touch it.',
                ),
            }),
        );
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
        this.view.set_content(
            emptyState(
                done ? 'object-select-symbolic' : 'dialog-warning-symbolic',
                done ? _('The phone accepted the unlock') : _('The unlock did not work'),
                sentence(text),
            ),
        );
    }
}
