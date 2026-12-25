// The USB bus, read again and again.
//
// sysfs has no change events a file monitor could see, and a read of the whole
// bus takes well under a millisecond, so this polls. The interval is short
// because a person holds keys while they wait for the answer.

import GLib from 'gi://GLib?version=2.0';

import { listInterfaces, listUsb } from '@phone-bench/host';
import type { BusDevice } from '@phone-bench/host';
import type { BusEntry } from '@phone-bench/core';

const INTERVAL_MS = 300;

/** Class, subclass and protocol of a fastboot interface. */
const FASTBOOT = 'ff/42/03';

/** The port and the device number: a new plug is a new entry. */
export function busEntry(device: BusDevice): BusEntry {
    const { name, address, vendorId, productId } = device;
    const fastboot = listInterfaces(device).some(({ type }) => type === FASTBOOT);
    return { key: `${name}/${address}`, vendorId, productId, fastboot };
}

export class BusWatcher {
    private readonly listeners = new Set<(devices: readonly BusDevice[]) => void>();
    private readonly read: () => BusDevice[];
    private source = 0;
    devices: readonly BusDevice[] = [];

    constructor(read: () => BusDevice[] = listUsb) {
        this.read = read;
    }

    /** Calls `listener` on every read, changed or not: a countdown runs on the same beat. */
    subscribe(listener: (devices: readonly BusDevice[]) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    start(): void {
        if (this.source !== 0) return;
        this.poll();
        this.source = GLib.timeout_add(GLib.PRIORITY_DEFAULT, INTERVAL_MS, () => {
            this.poll();
            return GLib.SOURCE_CONTINUE;
        });
    }

    stop(): void {
        if (this.source !== 0) GLib.source_remove(this.source);
        this.source = 0;
    }

    private poll(): void {
        try {
            this.devices = this.read();
        } catch {
            this.devices = []; // a machine without USB shows an empty bench
        }
        for (const listener of this.listeners) listener(this.devices);
    }
}
