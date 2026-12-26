// How much room Linux gives to the shared folders: a size, and what stays for Linux.

import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

import { _, fmt } from '@phone-bench/core';

import { largestGib, linuxLine } from '../shared-view.js';
import type { SharedPartitionState } from '../systems-api.js';
import Template, { GTypeName, InternalChildren } from './shared-room.blp';
import type { Children } from './shared-room.blp';

export interface SharedRoom extends Children {}
export class SharedRoom extends Gtk.Box {
    static {
        GObject.registerClass({ GTypeName, Template, InternalChildren }, this);
    }

    /** What the page does about it. */
    changed: () => void = () => undefined;
    find: () => void = () => undefined;
    grow: () => void = () => undefined;
    private state: SharedPartitionState | undefined;

    /** In whole GiB; 0 until somebody chose. */
    get gib(): number {
        return Math.round(this._amount.get_value());
    }

    /** `rest`: Linux does not fill its partition, after a change that broke off. */
    show_(state: SharedPartitionState, rest: boolean): void {
        this.state = state;
        const largest = largestGib(state);
        this._rest.set_visible(rest);
        this._amount.set_upper(largest);
        this._amount.set_value(0);
        this._size.set_subtitle(fmt(_('Up to {largest}'), { largest: String(largest) }));
        this._size.set_sensitive(largest > 0);
        this._slide.set_visible(largest > 0);
        this.onSize();
    }

    chose(file: string): void {
        this._rom.set_subtitle(file);
    }

    protected onSize(): void {
        const room = this.state?.room;
        if (room === undefined) return;
        this._linux.set_subtitle(linuxLine(room, this.gib));
        this.changed();
    }

    protected onFind(): void {
        this.find();
    }

    protected onGrow(): void {
        this.grow();
    }
}
