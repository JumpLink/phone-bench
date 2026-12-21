// Sphaira's byte pipe over two WebUSB bulk endpoints.
//
// WHY THIS IS MORE THAN A LOOP. The console says nothing until a person picks
// a file, so the first packet of a step may take minutes. `transferIn` and
// `transferOut` of @gjsify/webusb give up after a fixed 5 seconds, with an
// `AbortError`. What the kernel does then (do_proc_bulk in
// drivers/usb/core/devio.c): it kills the transfer and answers ETIMEDOUT. The
// endpoint is not halted and stays usable, but bytes that already arrived are
// thrown away, and for a write nobody learns how many bytes the device took.
//
// So a transfer may only be repeated when it cannot have been half done. One
// USB packet is that unit: it arrives as a whole or not at all. Every read and
// write here therefore begins with a transfer of at most one packet and
// repeats that one until the caller's patience ends. The rest goes in large
// transfers that must not time out: Sphaira hands the whole block to the USB
// controller at once (TransferAll in source/usb/base.cpp), so a block that
// began does not pause. If one does stall, the position in the stream is
// unknown and the link refuses any further use.
//
// The bytes on the wire are the same as with one long transfer: a full packet
// does not end a USB transfer.

import { _, fmt } from '../i18n.js';
import { SphairaError, SphairaTimeout } from './errors.js';
import { PACKET_SIZE, RESULT_ERROR, SPHAIRA_INTERFACE, packPacket } from './sphaira-packet.js';
import type { SphairaLink } from './sphaira-packet.js';

/** The part of a WebUSB device this link uses. */
export interface BulkDevice {
    transferIn(endpointNumber: number, length: number): Promise<{ data?: DataView; status?: string }>;
    transferOut(
        endpointNumber: number,
        data: Uint8Array<ArrayBuffer>,
    ): Promise<{ bytesWritten: number; status?: string }>;
    reset(): Promise<void>;
    releaseInterface(interfaceNumber: number): Promise<void>;
    close(): Promise<void>;
}

/** The two bulk endpoints, by number, and the size of one packet. */
export interface BulkEndpoints {
    readonly input: number;
    readonly output: number;
    readonly packetSize: number;
}

export interface UsbLinkOptions {
    /** How long a read or write waits for its first packet. The user picks files in that time. */
    readonly patienceMs?: number;
    readonly clock?: () => number;
    /** The person's words for a failure WebUSB does not tell apart; `undefined` keeps its message. */
    readonly explain?: (error: unknown) => string | undefined;
}

const CHUNK = 1 << 16;
const MAX_EMPTY_TRANSFERS = 8;
/** WebUSB's name for a transfer that ran into its deadline. */
const isTimeout = (error: unknown): boolean => (error as { name?: string } | null)?.name === 'AbortError';

export class SphairaUsbLink implements SphairaLink {
    private pending = new Uint8Array(0);
    private broken: SphairaError | undefined;
    private readonly patienceMs: number;
    private readonly clock: () => number;
    private readonly explain: (error: unknown) => string | undefined;

    constructor(
        private readonly device: BulkDevice,
        private readonly endpoints: BulkEndpoints,
        options: UsbLinkOptions = {},
    ) {
        this.patienceMs = options.patienceMs ?? 600_000;
        this.clock = options.clock ?? Date.now;
        this.explain = options.explain ?? (() => undefined);
    }

    async read(size: number): Promise<Uint8Array> {
        const out = new Uint8Array(size);
        const kept = this.pending.subarray(0, size);
        out.set(kept);
        this.pending = this.pending.slice(kept.length);
        let done = kept.length;
        let empty = 0;
        let limit = this.endpoints.packetSize;
        while (done < size) {
            const length = Math.min(size - done, limit);
            const part = await this.patiently(length, () => this.transferIn(length));
            out.set(part, done);
            done += part.length;
            if (part.length > 0) limit = CHUNK;
            empty = part.length > 0 ? 0 : empty + 1;
            if (empty > MAX_EMPTY_TRANSFERS) {
                throw new SphairaError(_('the console sent empty transfers instead of data'));
            }
        }
        return out;
    }

    async write(data: Uint8Array): Promise<void> {
        let limit = this.endpoints.packetSize;
        for (let start = 0; start < data.length;) {
            const part = data.subarray(start, start + limit);
            start += await this.patiently(part.length, () => this.transferOut(part));
            limit = CHUNK;
        }
    }

    /**
     * Waits for the console's first header and keeps it for the next read.
     *
     * On the console (2026-12-10) the first header did not always arrive. Two
     * states were seen. Sphaira can be waiting for a result to a header the host
     * never got; an error result makes its WaitForConnection loop send the header
     * again. Or it can be stuck right after the device enumerated; then only a
     * port reset brings the header, and a reset in the first state loses the
     * header that is already on its way, so the reset comes last. The address
     * stays the same across a reset.
     */
    async sync(seconds: number): Promise<void> {
        const deadline = this.clock() + seconds * 1000;
        for (let round = 1; ; round += 1) {
            const header = await this.unlessTimeout(() => this.transferIn(PACKET_SIZE));
            if (header !== undefined && header.length > 0) {
                this.pending = Uint8Array.from(header);
                return;
            }
            if (this.clock() >= deadline) {
                throw new SphairaError(
                    fmt(_('the console sent no header in {seconds} s: reopen its USB screen'), { seconds }),
                );
            }
            if (round % 3 === 0) await this.reset();
            else await this.unlessTimeout(() => this.transferOut(packPacket(RESULT_ERROR)));
        }
    }

    /** Gives the device back. The console may be gone already, which is no failure here. */
    async close(): Promise<void> {
        await this.device.releaseInterface(SPHAIRA_INTERFACE).catch(() => undefined);
        await this.device.close().catch(() => undefined);
    }

    private async reset(): Promise<void> {
        try {
            await this.device.reset();
        } catch (error) {
            throw new SphairaError(
                fmt(_("cannot reset the console's USB port: {error}"), { error: this.reason(error) }),
            );
        }
    }

    /** Repeats a transfer of one packet; a longer one that times out ends the link. */
    private async patiently<T>(length: number, transfer: () => Promise<T>): Promise<T> {
        const deadline = this.clock() + this.patienceMs;
        for (;;) {
            if (this.broken !== undefined) throw this.broken;
            try {
                return await transfer();
            } catch (error) {
                if (!(error instanceof SphairaTimeout)) throw error;
                if (length > this.endpoints.packetSize) {
                    this.broken = new SphairaError(
                        _('the console stopped in the middle of a block: start the exchange again'),
                    );
                    throw this.broken;
                }
                if (this.clock() >= deadline) throw error;
            }
        }
    }

    private async unlessTimeout<T>(transfer: () => Promise<T>): Promise<T | undefined> {
        try {
            return await transfer();
        } catch (error) {
            if (error instanceof SphairaTimeout) return undefined;
            throw error;
        }
    }

    private async transferIn(length: number): Promise<Uint8Array> {
        const { data, status } = await this.attempt(() =>
            this.device.transferIn(this.endpoints.input, length),
        );
        this.requireOk(status);
        return data === undefined
            ? new Uint8Array(0)
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }

    private async transferOut(data: Uint8Array): Promise<number> {
        const { bytesWritten, status } = await this.attempt(() =>
            this.device.transferOut(this.endpoints.output, data as Uint8Array<ArrayBuffer>),
        );
        this.requireOk(status);
        if (bytesWritten <= 0) throw new SphairaError(_('the console took no data'));
        return bytesWritten;
    }

    private requireOk(status: string | undefined): void {
        if (status !== undefined && status !== 'ok') {
            throw new SphairaError(fmt(_('the USB transfer failed: {error}'), { error: status }));
        }
    }

    private async attempt<T>(transfer: () => Promise<T>): Promise<T> {
        try {
            return await transfer();
        } catch (error) {
            if (isTimeout(error)) throw new SphairaTimeout(_('the console did not answer in time'));
            throw new SphairaError(this.reason(error));
        }
    }

    private reason(error: unknown): string {
        return this.explain(error) ?? (error instanceof Error ? error.message : String(error));
    }
}
