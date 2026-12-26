// What is saved of a phone, at the end of a save page.

import type Adw from 'gi://Adw?version=1';
import GLib from 'gi://GLib?version=2.0';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

import { _, backupGaps, fmt } from '@phone-bench/core';

import { HARDWARE_PAGE } from '../platform.js';
import type { StoredBackup, StoredCapture } from '../systems-api.js';
import '../widgets/empty-state.js';
import { infoRow } from '../widgets/parts.js';
import * as backupTemplate from './saved-backup.blp';
import type { Children as BackupChildren } from './saved-backup.blp';
import * as captureTemplate from './saved-capture.blp';
import type { Children as CaptureChildren } from './saved-capture.blp';

const notSaved = (name: string, error: string): Adw.ActionRow =>
    infoRow(fmt(_('Not saved: {partition}'), { partition: name }), error, 'dialog-warning-symbolic');
const sizeRow = (name: string, bytes: number): Adw.ActionRow => infoRow(name, GLib.format_size(bytes));

export interface SavedCapture extends CaptureChildren {}
export class SavedCapture extends Gtk.Box {
    static {
        const { GTypeName, InternalChildren, default: Template } = captureTemplate;
        GObject.registerClass({ GTypeName, Template, InternalChildren }, this);
    }

    constructor({ path, capture }: StoredCapture) {
        super();
        const { images, files, facts, missing, root, system } = capture;
        this._system.set_subtitle(system);
        this._folder.set_subtitle(path);
        this._hardware.set_subtitle(HARDWARE_PAGE);
        this._rootless.set_visible(!root);
        for (const { partition, bytes } of images) this._images.add(sizeRow(partition, bytes));
        if (files !== undefined) this._images.add(sizeRow(files.name, files.bytes));
        this._facts.add(infoRow(facts.join(', ')));
        for (const { name, error } of missing) this._facts.add(notSaved(name, error));
    }
}

export interface SavedBackup extends BackupChildren {}
export class SavedBackup extends Gtk.Box {
    static {
        const { GTypeName, InternalChildren, default: Template } = backupTemplate;
        GObject.registerClass({ GTypeName, Template, InternalChildren }, this);
    }

    constructor({ path, backup }: StoredBackup) {
        super();
        const rows = [
            ...backupGaps(backup).map((gap) =>
                infoRow(_('Something is missing'), gap, 'dialog-warning-symbolic'),
            ),
            ...backup.failed.map(({ partition, error }) => notSaved(partition, error)),
            ...backup.parts
                .filter(({ empty }) => !empty)
                .map(({ partition, bytes }) => sizeRow(partition, bytes)),
            infoRow(_('Folder'), path),
        ];
        for (const row of rows) this._parts.add(row);
    }
}
