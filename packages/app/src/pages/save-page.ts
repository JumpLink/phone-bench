// Saves something of this phone: a page that works, then says what is saved.

import GObject from 'gi://GObject?version=2.0';
import type Gtk from 'gi://Gtk?version=4.0';

import { _, fmt } from '@phone-bench/core';

import type { Shell } from '../shell.js';
import { errorText, sentence } from '../text.js';
import { EmptyState } from '../widgets/empty-state.js';
import { BenchPage } from './bench-page.js';
import Template, { GTypeName, InternalChildren } from './save-page.blp';
import type { Children } from './save-page.blp';
import { SavedBackup, SavedCapture } from './saved.js';

GObject.type_ensure(EmptyState.$gtype);

type Say = (part: string, index: number, count: number) => void;

interface Saving {
    readonly title: string;
    readonly heading: string;
    /** Saves, and says what the page shows at the end. */
    readonly save: (say: Say) => Promise<Gtk.Widget>;
}

export interface SavePage extends Children {
    _failed: EmptyState;
}
/** Works at once, shows how far it is, and cannot be left until it has ended. */
export class SavePage extends BenchPage {
    static {
        GObject.registerClass({ GTypeName, Template, InternalChildren }, this);
    }

    constructor(shell: Shell, { title, heading, save }: Saving) {
        super(shell);
        this.set_title(title);
        this._working.set_title(heading);
        void this.work(save);
    }

    private async work(save: Saving['save']): Promise<void> {
        let saved: Gtk.Widget | undefined;
        let problem = '';
        try {
            saved = await save((partition, index, count) =>
                this._working.set_description(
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
        if (saved === undefined) {
            this._failed.description = sentence(problem);
            this._states.set_visible_child(this._failed);
            return;
        }
        this._saved.set_child(saved);
        this._states.set_visible_child(this._done);
    }
}

/** The drivers and hardware facts, for people who bring another system to this phone. */
export const capturePage = (shell: Shell, port: string): SavePage =>
    new SavePage(shell, {
        title: _('Drivers and hardware'),
        heading: _('Saving the drivers of this phone…'),
        save: async (say) => new SavedCapture(await shell.bench.backend.capture(port, say)),
    });

export const backupPage = (shell: Shell, port: string): SavePage =>
    new SavePage(shell, {
        title: _('Backup'),
        heading: _('Saving the data of this phone…'),
        save: async (say) => new SavedBackup(await shell.bench.backend.backup(port, say)),
    });
