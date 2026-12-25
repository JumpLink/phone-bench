// Saves something of this phone: a page that works, then says what is saved.

import Adw from 'gi://Adw?version=1';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject?version=2.0';
import type Gtk from 'gi://Gtk?version=4.0';

import { _, backupGaps, fmt } from '@phone-bench/core';
import { HARDWARE_PAGE } from '@phone-bench/host';

import type { Shell } from '../shell.js';
import type { StoredBackup, StoredCapture } from '../systems-api.js';
import { errorText, sentence } from '../text.js';
import { emptyState, group, infoRow } from '../widgets/parts.js';
import { BenchPage } from './bench-page.js';

type Say = (part: string, index: number, count: number) => void;

interface Saving {
    readonly title: string;
    readonly heading: string;
    /** Saves, and says what the page shows at the end. */
    readonly save: (say: Say) => Promise<Gtk.Widget[]>;
}

/** Works at once, shows how far it is, and cannot be left until it has ended. */
export class SavePage extends BenchPage {
    static {
        GObject.registerClass({ GTypeName: 'PhoneBenchSavePage' }, this);
    }

    constructor(shell: Shell, { title, heading, save }: Saving) {
        super(shell, title);
        this.set_can_pop(false);
        const status = new Adw.StatusPage({
            paintable: new Adw.SpinnerPaintable(),
            title: heading,
            description: _('Leave it on the cable. When it asks about root access, allow it.'),
        });
        this.view.set_content(status);
        void this.work(save, (partition, index, count) =>
            status.set_description(
                fmt(_('Saving {partition} ({number} of {count})'), { partition, number: index + 1, count }),
            ),
        );
    }

    private async work(save: Saving['save'], say: Say): Promise<void> {
        let saved: Gtk.Widget[] | undefined;
        let problem = '';
        try {
            saved = await save(say);
        } catch (error) {
            problem = errorText(error);
        }
        if (this.released) return;
        this.set_can_pop(true);
        if (saved === undefined) {
            this.view.set_content(
                emptyState('dialog-warning-symbolic', _('Nothing was saved'), sentence(problem)),
            );
            return;
        }
        this.showColumn(...saved);
    }
}

const notSaved = (name: string, error: string): Gtk.Widget =>
    infoRow(fmt(_('Not saved: {partition}'), { partition: name }), error, 'dialog-warning-symbolic');
const sizeRow = (name: string, bytes: number): Gtk.Widget => infoRow(name, GLib.format_size(bytes));

function captureWidgets({ path, capture }: StoredCapture): Gtk.Widget[] {
    const { images, files, facts, missing, root, system } = capture;
    return [
        emptyState(
            'object-select-symbolic',
            _('The drivers of this phone are saved'),
            _(
                'The drivers and the firmware belong to their makers: do not publish them. The page about the hardware is made to be shown to others.',
            ),
        ),
        group('', [
            infoRow(_('System'), system),
            infoRow(_('Folder'), path),
            infoRow(_('The hardware on one page'), HARDWARE_PAGE),
            ...(root
                ? []
                : [
                      infoRow(
                          _('Without root'),
                          _(
                              'The phone gives no root, so there are no images: only the files and facts everybody may read.',
                          ),
                          'dialog-warning-symbolic',
                      ),
                  ]),
        ]),
        group(_('Images'), [
            ...images.map(({ partition, bytes }) => sizeRow(partition, bytes)),
            ...(files === undefined ? [] : [sizeRow(files.name, files.bytes)]),
        ]),
        group(_('Hardware facts'), [
            infoRow(facts.join(', ')),
            ...missing.map(({ name, error }) => notSaved(name, error)),
        ]),
    ];
}

function backupWidgets({ path, backup }: StoredBackup): Gtk.Widget[] {
    const saved = backup.parts.filter(({ empty }) => !empty);
    return [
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
            ...backup.failed.map(({ partition, error }) => notSaved(partition, error)),
            ...saved.map(({ partition, bytes }) => sizeRow(partition, bytes)),
            infoRow(_('Folder'), path),
        ]),
    ];
}

/** The drivers and hardware facts, for people who bring another system to this phone. */
export const capturePage = (shell: Shell, port: string): SavePage =>
    new SavePage(shell, {
        title: _('Drivers and hardware'),
        heading: _('Saving the drivers of this phone…'),
        save: async (say) => captureWidgets(await shell.bench.backend.capture(port, say)),
    });

export const backupPage = (shell: Shell, port: string): SavePage =>
    new SavePage(shell, {
        title: _('Backup'),
        heading: _('Saving the data of this phone…'),
        save: async (say) => backupWidgets(await shell.bench.backend.backup(port, say)),
    });
