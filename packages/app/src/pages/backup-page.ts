// Saves what exists only in this phone: a page that works, then says what is saved.

import Adw from 'gi://Adw?version=1';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject?version=2.0';

import { _, backupGaps, fmt } from '@phone-bench/core';

import type { Shell } from '../shell.js';
import type { StoredBackup } from '../systems-api.js';
import { errorText, sentence } from '../text.js';
import { emptyState, group, infoRow } from '../widgets/parts.js';
import { BenchPage } from './bench-page.js';

export class BackupPage extends BenchPage {
    static {
        GObject.registerClass({ GTypeName: 'PhoneBenchBackupPage' }, this);
    }

    constructor(shell: Shell, port: string) {
        super(shell, _('Backup'));
        this.set_can_pop(false);
        const status = new Adw.StatusPage({
            paintable: new Adw.SpinnerPaintable(),
            title: _('Saving the data of this phone…'),
            description: _('Leave it on the cable. When it asks about root access, allow it.'),
        });
        this.view.set_content(status);
        void this.work(port, (text) => status.set_description(text));
    }

    private async work(port: string, say: (text: string) => void): Promise<void> {
        let stored: StoredBackup | undefined;
        let problem = '';
        try {
            stored = await this.shell.bench.backend.backup(port, (partition, index, count) =>
                say(
                    fmt(_('Saving {partition} ({number} of {count})'), {
                        partition,
                        number: index + 1,
                        count,
                    }),
                ),
            );
        } catch (error) {
            problem = errorText(error);
        }
        if (this.released) return;
        this.set_can_pop(true);
        if (stored === undefined) {
            this.view.set_content(
                emptyState('dialog-warning-symbolic', _('Nothing was saved'), sentence(problem)),
            );
            return;
        }
        this.showSaved(stored);
    }

    private showSaved({ path, backup }: StoredBackup): void {
        const saved = backup.parts.filter(({ empty }) => !empty);
        this.showColumn(
            emptyState(
                'object-select-symbolic',
                _('The data of this phone is saved'),
                _(
                    'The files hold the IMEI and fit only this one phone. Keep them private, and keep a copy somewhere else.',
                ),
            ),
            group(_('In the backup'), [
                ...backupGaps(backup).map((gap) =>
                    infoRow(_('Something is missing'), gap, 'dialog-warning-symbolic'),
                ),
                ...backup.failed.map(({ partition, error }) =>
                    infoRow(
                        fmt(_('Not saved: {partition}'), { partition }),
                        error,
                        'dialog-warning-symbolic',
                    ),
                ),
                ...saved.map(({ partition, bytes }) => infoRow(partition, GLib.format_size(bytes))),
                infoRow(_('Folder'), path),
            ]),
        );
    }
}
