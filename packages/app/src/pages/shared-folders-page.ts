// The folders Linux and Android on one phone share: a switch for each, then one question, then the change.

import type Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio?version=2.0';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

import {
    DEFAULT_SHARED_FOLDERS,
    SHARED_FOLDERS,
    _,
    sharedFoldersConfirmation,
    sharedFoldersQuestion,
} from '@phone-bench/core';
import type { PhoneModel, SharedFolder, SharedFoldersPlan } from '@phone-bench/core';

import { androidLine, choiceProblem } from '../shared-view.js';
import type { Shell } from '../shell.js';
import type { PackageEvent, SharedFoldersState } from '../systems-api.js';
import { errorText, sentence } from '../text.js';
import { ask } from '../widgets/ask.js';
import { EmptyState } from '../widgets/empty-state.js';
import { Pill } from '../widgets/pill.js';
import { BenchPage } from './bench-page.js';
import Template, { GTypeName, InternalChildren } from './shared-folders-page.blp';
import type { Children } from './shared-folders-page.blp';

GObject.type_ensure(EmptyState.$gtype);
GObject.type_ensure(Pill.$gtype);

function eventText({ kind }: PackageEvent): string {
    switch (kind) {
        case 'bootloader':
            return _('The phone restarts into its bootloader.');
        case 'open':
            return _('The phone starts its recovery from memory.');
        case 'restart':
            return _('The phone restarts.');
        default:
            return _('The bench writes to the phone. Leave it on the cable.');
    }
}

export interface SharedFoldersPage extends Children {
    _result: EmptyState;
    _save: Pill;
    _back: Pill;
}
export class SharedFoldersPage extends BenchPage {
    static {
        GObject.registerClass({ GTypeName, Template, InternalChildren }, this);
    }

    private readonly port: string;
    private readonly model: PhoneModel;
    private readonly switches: Readonly<Record<SharedFolder, Adw.SwitchRow>> = {
        pictures: this._pictures,
        videos: this._videos,
        music: this._music,
        downloads: this._downloads,
        documents: this._documents,
    };
    private before: SharedFoldersState | undefined;
    private zip: string | undefined;

    constructor(shell: Shell, model: PhoneModel, port: string) {
        super(shell);
        this.model = model;
        this.port = port;
        void this.read();
    }

    private get chosen(): SharedFolder[] {
        return SHARED_FOLDERS.filter((name) => this.switches[name].get_active());
    }

    /** The change also works when this fails: it reads the phone again in the recovery it opens. */
    private async read(): Promise<void> {
        let problem = '';
        try {
            this.before = await this.shell.bench.backend.sharedFolders(this.port);
        } catch (error) {
            problem = errorText(error);
        }
        if (this.released) return;
        const { before } = this;
        if (before?.partition === false) {
            this._result.say(
                'dialog-information-symbolic',
                _('This phone has no shared partition'),
                before.problems.map(sentence).join('\n\n'),
            );
            this._states.set_visible_child(this._result);
            return;
        }
        this._notice.set_visible(before === undefined || before.problems.length > 0);
        if (before !== undefined && before.problems.length > 0) {
            this._unread.set_title(_('This phone cannot get the Android side'));
            problem = before.problems.join('\n');
        }
        this._unread.set_subtitle(problem === '' ? '' : sentence(problem));
        const folders = before?.folders ?? DEFAULT_SHARED_FOLDERS;
        for (const name of SHARED_FOLDERS) this.switches[name].set_active(folders.includes(name));
        const { title, subtitle } = androidLine(before?.android ?? 'unknown');
        this._android.set_title(title);
        this._android.set_subtitle(subtitle);
        this.showForm();
    }

    private showForm(): void {
        this._states.set_visible_child(this._form);
        this._save.set_visible(true);
        this._back.set_visible(false);
        this._thumb.set_visible(true);
        this.onChoice();
    }

    protected onChoice(): void {
        const { before, chosen: folders, zip: rom } = this;
        const problem = choiceProblem({ before, folders, rom });
        this._problem.set_label(problem ?? '');
        this._problem.set_visible(problem !== undefined);
        this._save.set_sensitive(problem === undefined);
    }

    protected onFind(): void {
        const zips = new Gtk.FileFilter({ name: _('Zip files') });
        zips.add_suffix('zip');
        const filters = new Gio.ListStore({ itemType: Gtk.FileFilter.$gtype });
        filters.append(zips);
        const dialog = new Gtk.FileDialog({ title: _('Zip of the installed LineageOS'), filters });
        dialog.open(this.get_root() as Gtk.Window | null, null, (_source, result) => {
            let path: string | null | undefined;
            try {
                path = dialog.open_finish(result)?.get_path();
            } catch {
                // Closed without a choice.
                return;
            }
            if (path === null || path === undefined || this.released) return;
            this.zip = path;
            this._rom.set_subtitle(path.split('/').at(-1) ?? path);
            this.onChoice();
        });
    }

    protected onBack(): void {
        this.showForm();
    }

    protected onSave(): void {
        void this.plan();
    }

    private work(title: string, text: string): void {
        this._working.set_title(title);
        this._working.set_description(text);
        this._states.set_visible_child(this._working);
        this._thumb.set_visible(false);
    }

    private async plan(): Promise<void> {
        const phone = this.shell.phones.at(this.port);
        if (phone === undefined) {
            this.shell.toast(_('The phone is not connected'));
            return;
        }
        this.work(_('Checking the files…'), _('Nothing is written to the phone yet.'));
        try {
            const plan = await this.shell.bench.backend.planSharedFolders(this.model, phone, {
                folders: this.chosen,
                rom: this.zip,
            });
            if (this.released) return;
            this.showForm();
            ask(sharedFoldersQuestion(plan), this, () => void this.change(plan));
        } catch (error) {
            if (!this.released) this.fail(_('The folders were not changed'), error);
        }
    }

    private async change(plan: SharedFoldersPlan): Promise<void> {
        this.work(_('Changing the shared folders…'), _('Leave the phone on the cable.'));
        this.set_can_pop(false);
        try {
            await this.shell.occupy(_('The shared folders of a phone are being changed'), () =>
                this.shell.bench.backend.shareFolders(plan, {
                    confirm: sharedFoldersConfirmation(plan),
                    onEvent: (event) => this._working.set_description(eventText(event)),
                }),
            );
            this._result.say(
                'object-select-symbolic',
                _('The new choice is on the phone'),
                _(
                    'Each of the two systems reads it when it starts the next time, and moves the files that are in these folders now.',
                ),
            );
            this._states.set_visible_child(this._result);
        } catch (error) {
            // It may have stopped after a write, so this does not claim that nothing changed.
            this.fail(_('The change did not finish'), error);
        } finally {
            this.set_can_pop(true);
        }
    }

    private fail(title: string, error: unknown): void {
        this._result.say('dialog-warning-symbolic', title, sentence(errorText(error)));
        this._states.set_visible_child(this._result);
        this._problem.set_visible(false);
        this._save.set_visible(false);
        this._back.set_visible(true);
        this._thumb.set_visible(true);
    }
}
