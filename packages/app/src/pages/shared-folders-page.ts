// The folders Linux and Android on one phone share: a switch for each, then one question, then the change.
// Without the partition for them the page offers to make it, and with it to take it away.

import type Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio?version=2.0';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

import {
    DEFAULT_SHARED_FOLDERS,
    SHARED_FOLDERS,
    _,
    partitionConfirmation,
    partitionQuestion,
    sharedFoldersConfirmation,
    sharedFoldersQuestion,
    untriedProblem,
    wayBackTexts,
} from '@phone-bench/core';
import type { PartitionChangePlan, PhoneModel, SharedFolder, SharedFoldersPlan } from '@phone-bench/core';

import {
    androidLine,
    changeProgress,
    choiceProblem,
    eventText,
    gibToBytes,
    isTableBroken,
    pageError,
    partitionEventText,
    readShared,
    roomProblem,
} from '../shared-view.js';
import type { Shell } from '../shell.js';
import type { SharedFoldersState, SharedPartitionState } from '../systems-api.js';
import { sentence } from '../text.js';
import { ask } from '../widgets/ask.js';
import { EmptyState } from '../widgets/empty-state.js';
import { Pill } from '../widgets/pill.js';
import { SharedRoom } from '../widgets/shared-room.js';
import { BenchPage } from './bench-page.js';
import Template, { GTypeName, InternalChildren } from './shared-folders-page.blp';
import type { Children } from './shared-folders-page.blp';

GObject.type_ensure(EmptyState.$gtype);
GObject.type_ensure(Pill.$gtype);
GObject.type_ensure(SharedRoom.$gtype);

/** The ports where a change of the partition failed and nobody has seen since how the phone is. Outlives the page. */
const UNSURE = new Set<string>();

export interface SharedFoldersPage extends Children {
    _result: EmptyState;
    _save: Pill;
    _make: Pill;
    _next: Pill;
    _room: SharedRoom;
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
    private space: SharedPartitionState | undefined;
    private zip: string | undefined;
    private onward: () => void = () => undefined;

    constructor(shell: Shell, model: PhoneModel, port: string) {
        super(shell);
        this.model = model;
        this.port = port;
        this._room.changed = () => this.onRoom();
        this._room.find = () => this.onFind();
        this._room.grow = () => void this.planPartition();
        this._away.set_visible(untriedProblem(model) === undefined);
        void this.read();
    }

    private get chosen(): SharedFolder[] {
        return SHARED_FOLDERS.filter((name) => this.switches[name].get_active());
    }

    private async read(): Promise<void> {
        this.work(_('Reading the phone…'), '');
        const { port, model } = this;
        const view = await readShared(this.shell.bench.backend, model.codename, port, UNSURE.has(port));
        if (this.released) return;
        // The phone answered, so its state is known again.
        if (view.kind !== 'unread' && view.kind !== 'broken' && !('error' in view)) UNSURE.delete(port);
        const title = _('This phone has no shared partition');
        switch (view.kind) {
            case 'broken':
                this.finish(
                    'dialog-warning-symbolic',
                    _('Do not restart the phone'),
                    [_('Leave it on and on the cable.'), ...wayBackTexts(view.back)].join('\n\n'),
                    _('End the change…'),
                    () => void this.planPartition(),
                );
                break;
            case 'unread':
                this.showUnread(view.error);
                break;
            case 'folders':
                this.showFolders(view.before, view.error);
                break;
            case 'none':
                this.finish('dialog-information-symbolic', title, view.problems.map(sentence).join('\n\n'));
                break;
            case 'room':
                this.space = view.space;
                this._room.show_(view.space, view.rest);
                this.showRoom();
                // What is new stands on top.
                this._roomy.get_vadjustment().set_value(0);
        }
    }

    /** The change of the folders also works without `before`: it reads the phone again in the recovery it opens. */
    private showFolders(before: SharedFoldersState | undefined, error: unknown): void {
        this.before = before;
        this._notice.set_visible(before === undefined || before.problems.length > 0);
        if (before === undefined) {
            this._unread.set_title(_('The bench cannot see the present choice'));
            this._unread.set_subtitle(pageError(error));
        } else if (before.problems.length > 0) {
            this._unread.set_title(_('This phone cannot get the Android side'));
            this._unread.set_subtitle(sentence(before.problems.join('\n')));
        }
        const folders = before?.folders ?? DEFAULT_SHARED_FOLDERS;
        for (const name of SHARED_FOLDERS) this.switches[name].set_active(folders.includes(name));
        const { title, subtitle } = androidLine(before?.android ?? 'unknown');
        this._android.set_title(title);
        this._android.set_subtitle(subtitle);
        this.showForm();
    }

    /** A change failed, and the bench does not know how the phone is. */
    private showUnread(error: unknown): void {
        this.finish(
            'dialog-warning-symbolic',
            _('Do not restart the phone'),
            [
                _(
                    'The bench could not read the phone, so it does not know whether its partition table is whole. Leave the phone on and on the cable.',
                ),
                pageError(error),
            ].join('\n\n'),
            _('Look at the phone again'),
            () => void this.read(),
        );
    }

    private showForm(): void {
        this._states.set_visible_child(this._form);
        this.offer(this._save);
        this.onChoice();
    }

    private showRoom(): void {
        this._states.set_visible_child(this._roomy);
        this.offer(this._make);
        this.onRoom();
    }

    /** The one button at the thumb. */
    private offer(button: Pill): void {
        for (const one of [this._save, this._make, this._next]) one.set_visible(one === button);
        this._thumb.set_visible(true);
    }

    private showProblem(problem: string | undefined, button: Pill): void {
        this._problem.set_label(problem === undefined ? '' : sentence(problem));
        this._problem.set_visible(problem !== undefined);
        button.set_sensitive(problem === undefined);
    }

    private onRoom(): void {
        if (this.space !== undefined) {
            this.showProblem(roomProblem(this.model, this.space, this._room.gib), this._make);
        }
    }

    protected onChoice(): void {
        const { before, chosen: folders, zip: rom } = this;
        this.showProblem(choiceProblem({ before, folders, rom }), this._save);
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
            const name = path.split('/').at(-1) ?? path;
            this._rom.set_subtitle(name);
            this._room.chose(name);
            if (this._states.get_visible_child() === this._form) this.onChoice();
        });
    }

    protected onNext(): void {
        this.onward();
    }

    protected onMake(): void {
        void this.planPartition(gibToBytes(this._room.gib));
    }

    protected onTakeAway(): void {
        void this.planPartition();
    }

    protected onSave(): void {
        void this.plan();
    }

    private work(title: string, text: string): void {
        this._working.set_title(title);
        this._working.set_description(text);
        this._progress.set_visible(false);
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
            if (!this.released) {
                this.fail(_('The folders were not changed'), error, _('Back to the choice'), () =>
                    this.showForm(),
                );
            }
        }
    }

    private async change(plan: SharedFoldersPlan): Promise<void> {
        this.work(_('Changing the shared folders…'), _('Leave the phone on the cable.'));
        this.set_can_pop(false);
        try {
            await this.shell.occupy(_('The shared folders of a phone are being changed'), () =>
                this.shell.bench.backend.shareFolders(plan, {
                    confirm: sharedFoldersConfirmation(plan),
                    onEvent: ({ kind }) => this._working.set_description(eventText(kind)),
                }),
            );
            this.finish(
                'object-select-symbolic',
                _('The new choice is on the phone'),
                _(
                    'Each of the two systems reads it when it starts the next time, and moves the files that are in these folders now.',
                ),
            );
        } catch (error) {
            // It may have stopped after a write, so this does not claim that nothing changed.
            this.fail(_('The change did not finish'), error, _('Back to the choice'), () => this.showForm());
        } finally {
            this.set_can_pop(true);
        }
    }

    /** With `bytes` it makes the partition, without it takes it away. Reads the phone, then asks. */
    private async planPartition(bytes?: number): Promise<void> {
        const phone = this.shell.phones.at(this.port);
        if (phone === undefined) {
            this.shell.toast(_('The phone is not connected'));
            return;
        }
        const from = this._states.get_visible_child();
        const button = [this._save, this._make, this._next].find((one) => one.get_visible()) ?? this._next;
        const goBack = (): void => {
            if (from !== null) this._states.set_visible_child(from);
            this.offer(button);
        };
        this.work(_('Reading the phone…'), _('Nothing is written to the phone yet.'));
        try {
            const plan = await this.shell.bench.backend.planPartitionChange(this.model, phone, {
                bytes,
                recovery: this.zip,
            });
            if (this.released) return;
            goBack();
            ask(partitionQuestion(plan), this, () => void this.changePartition(plan));
        } catch (error) {
            if (this.released) return;
            if (UNSURE.has(this.port)) {
                this.showUnread(error);
                return;
            }
            this.fail(
                _('The partition was not changed'),
                error,
                _('Look at the phone again'),
                () => void this.read(),
            );
        }
    }

    private async changePartition(plan: PartitionChangePlan): Promise<void> {
        const make = plan.change === 'make';
        this.work(
            make ? _('Making the partition…') : _('Taking the partition away…'),
            _('Leave the phone on the cable.'),
        );
        this._progress.set_fraction(0);
        this._progress.set_visible(true);
        const progress = changeProgress(plan.change);
        this.set_can_pop(false);
        try {
            await this.shell.occupy(_('The partition table of a phone is being changed'), () =>
                this.shell.bench.backend.changePartition(plan, {
                    confirm: partitionConfirmation(plan),
                    onEvent: ({ kind }) => {
                        this._working.set_description(partitionEventText(kind));
                        this._progress.set_fraction(progress(kind));
                    },
                }),
            );
            UNSURE.delete(this.port);
            if (make) {
                this.finish(
                    'object-select-symbolic',
                    _('The partition is there'),
                    _('No folder is shared yet. Wait until the phone has started, then choose the folders.'),
                    _('Choose the folders'),
                    () => void this.read(),
                );
            } else {
                this.finish(
                    'object-select-symbolic',
                    _('Linux has its room back'),
                    _('Both systems use folders of their own again when they start the next time.'),
                );
            }
        } catch (error) {
            UNSURE.add(this.port);
            const broken = isTableBroken(error);
            this.fail(
                broken ? _('Do not restart the phone') : _('The change did not finish'),
                error,
                broken ? _('End the change…') : _('Look at the phone again'),
                () => void (broken ? this.planPartition() : this.read()),
            );
        } finally {
            this.set_can_pop(true);
        }
    }

    /** Shows how something ended, with a way on when there is one. */
    private finish(icon: string, title: string, text: string, next?: string, onward?: () => void): void {
        this._result.say(icon, title, text);
        this._states.set_visible_child(this._end);
        this._problem.set_visible(false);
        this._thumb.set_visible(false);
        if (next === undefined || onward === undefined) return;
        this._next.text = next;
        this.onward = onward;
        this.offer(this._next);
    }

    private fail(title: string, error: unknown, next: string, onward: () => void): void {
        this.finish('dialog-warning-symbolic', title, pageError(error), next, onward);
    }
}
