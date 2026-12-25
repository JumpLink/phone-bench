// The phones on the cable, read when the bus says that something changed.
//
// A read talks to the phone, so it does not run on every beat of the bus. A
// phone answers some seconds after its plug, and allowing USB debugging does
// not show on the bus at all; both get their own reads.

import type { BusWatcher } from './bus-watcher.js';
import type { ComputerState, DetectedPhone, SystemsBackend } from './systems-api.js';
import { errorText } from './text.js';

/** After a change of the bus: at once, and when a slow phone has started its USB side. */
const READS_MS = [0, 2_000, 6_000];
/** While a phone waits for the person or for its charger, and for this computer: the bus shows none of it. */
const PROBLEM_MS = 3_000;

export class PhoneWatcher {
    private readonly backend: SystemsBackend;
    private readonly bus: BusWatcher;
    private readonly now: () => number;
    private readonly listeners = new Set<() => void>();
    private seen: string | undefined;
    private due: number[] = [];
    private last = 0;
    private looked = -Infinity;
    private reading: Promise<void> | undefined;
    private paused = false;
    phones: readonly DetectedPhone[] = [];
    /** What this computer needs before an install, and what may be wrong with the cable. */
    computer: ComputerState = {};
    /** Why the phones could not be read. */
    error: string | undefined;

    constructor(backend: SystemsBackend, bus: BusWatcher, now: () => number = Date.now) {
        this.backend = backend;
        this.bus = bus;
        this.now = now;
        bus.subscribe(() => this.tick());
    }

    /** Calls `listener` when the phones changed. */
    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    at(port: string | undefined): DetectedPhone | undefined {
        return port === undefined ? undefined : this.phones.find((phone) => phone.port === port);
    }

    /** An install owns its phone: a read in between could disturb it. */
    pause(): void {
        this.paused = true;
    }

    resume(): void {
        this.paused = false;
        this.due = [this.now()];
    }

    /** One beat of the bus. */
    tick(): void {
        const now = this.now();
        const seen = this.bus.devices.map(({ name, address }) => `${name}/${address}`).join();
        if (seen !== this.seen) {
            this.seen = seen;
            this.due = READS_MS.map((delay) => now + delay);
        }
        if (this.paused) return;
        this.look(now);
        if (this.reading !== undefined) return;
        const waits =
            this.phones.some(({ problem, facts }) => problem !== undefined || facts.batteryOk === false) &&
            now - this.last >= PROBLEM_MS;
        if (!waits && (this.due[0] ?? Infinity) > now) return;
        this.due = this.due.filter((at) => at > now);
        void this.read();
    }

    private look(now: number): void {
        if (now - this.looked < PROBLEM_MS) return;
        this.looked = now;
        const before = JSON.stringify(this.computer);
        this.computer = this.backend.computer();
        if (JSON.stringify(this.computer) !== before) this.tell();
    }

    private tell(): void {
        for (const listener of this.listeners) listener();
    }

    read(): Promise<void> {
        this.reading ??= this.readNow().finally(() => {
            this.reading = undefined;
            this.last = this.now();
        });
        return this.reading;
    }

    private async readNow(): Promise<void> {
        const before = JSON.stringify([this.phones, this.error]);
        try {
            this.phones = await this.backend.phones();
            this.error = undefined;
        } catch (error) {
            this.phones = [];
            this.error = errorText(error);
        }
        if (JSON.stringify([this.phones, this.error]) !== before) this.tell();
    }
}
