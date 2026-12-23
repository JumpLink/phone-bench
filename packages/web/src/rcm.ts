// The RCM protocol over the browser's WebUSB: the core's envelope and
// upload, with the USB transfers the page performs.
//
// The protocol is @phone-bench/core's; this module only supplies the
// RcmConnection over a real USBDevice and never rebuilds the envelope.

import {
    BenchError,
    SEND_CHUNK_SIZE,
    STACK_COPY_LENGTH,
    UsageError,
    buildEnvelope,
    fmt,
    transferChunkCount,
    uploadEnvelope,
} from '@phone-bench/core';
import type { RcmConnection } from '@phone-bench/core';

import { messageOf } from './dom.js';
import { t } from './i18n.js';
import { isRcmDevice } from './usb.js';
import type { RcmUsbDevice, UsbControlTransferParameters } from './usb.js';

/** The bulk endpoint of the RCM protocol, in and out. */
export const RCM_ENDPOINT = 1;

/**
 * The status the page reports for the trigger.
 *
 * The browser has no URB status to hand back: the request is submitted and the
 * device resets before it answers. Zero means submitted, not completed.
 */
export const TRIGGER_SUBMITTED = 0;

/**
 * The setup packet of the stack-copy trigger.
 *
 * Chromium validates it strictly. For an endpoint recipient wIndex must be a
 * real endpoint, and 1 is the RCM endpoint; the oversized copy must take the
 * endpoint GET_STATUS path (bmRequestType 0x82), not the device one (0x80),
 * which is a different request and does not trigger the copy.
 */
export function triggerSetup(): UsbControlTransferParameters {
    return {
        requestType: 'standard',
        recipient: 'endpoint',
        request: 0,
        value: 0,
        index: RCM_ENDPOINT,
    };
}

/** The RCM protocol over one WebUSB device: endpoint 1 in and out, the control trigger. */
export class WebUsbRcm implements RcmConnection {
    private readonly device: RcmUsbDevice;

    constructor(device: RcmUsbDevice) {
        this.device = device;
    }

    /** Opens the device and claims the RCM interface; the caller closes it. */
    async open(): Promise<void> {
        await this.device.open();
        try {
            await this.device.claimInterface(0);
        } catch (error) {
            await this.device.close().catch(() => undefined);
            throw new BenchError(
                fmt(t('cannot claim the RCM USB interface: {error}'), { error: messageOf(error) }),
            );
        }
    }

    async close(): Promise<void> {
        try {
            await this.device.releaseInterface(0);
        } catch {
            // Closing the device releases the interface too.
        }
        try {
            await this.device.close();
        } catch {
            // The console may already be gone after the trigger.
        }
    }

    async readDeviceId(): Promise<Uint8Array> {
        const result = await this.device.transferIn(RCM_ENDPOINT, 16);
        if (result.status !== 'ok') {
            throw new BenchError(fmt(t('RCM USB transfer failed: {status}'), { status: result.status }));
        }
        const data = result.data;
        const bytes =
            data === undefined
                ? new Uint8Array()
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        if (bytes.length !== 16) {
            throw new BenchError(
                fmt(t('RCM returned a short device ID: {got} of 16 bytes'), {
                    got: String(bytes.length),
                }),
            );
        }
        // The ID is protocol state, not a stable identity. Do not log it.
        return bytes;
    }

    async writeChunk(data: Uint8Array): Promise<void> {
        if (!(data.length > 0 && data.length <= SEND_CHUNK_SIZE)) {
            throw new UsageError(t('RCM chunks must contain 1 to 4096 bytes'));
        }
        const result = await this.device.transferOut(RCM_ENDPOINT, new Uint8Array(data));
        if (result.status !== 'ok') {
            throw new BenchError(fmt(t('RCM USB transfer failed: {status}'), { status: result.status }));
        }
        if (result.bytesWritten !== data.length) {
            throw new BenchError(
                fmt(t('short RCM write: {written} of {size} bytes'), {
                    written: String(result.bytesWritten),
                    size: String(data.length),
                }),
            );
        }
    }

    /**
     * Submits the stack-copy request and does not wait for an answer.
     *
     * The bootROM copies when the request arrives and then runs the payload,
     * which resets USB before the transfer could complete. Chromium therefore
     * rejects the promise; that rejection is the expected end, not an error.
     */
    async trigger(length: number): Promise<number> {
        if (length !== STACK_COPY_LENGTH) {
            throw new UsageError(
                fmt(t('invalid RCM stack-copy length: {length}'), { length: String(length) }),
            );
        }
        void this.device.controlTransferIn(triggerSetup(), length).catch(() => undefined);
        return TRIGGER_SUBMITTED;
    }
}

/** What one upload reports back to the page. */
export interface InjectProgress {
    readonly phase: 'device-id' | 'upload' | 'trigger';
    readonly done: number;
    readonly total: number;
}

export interface InjectOptions {
    readonly onProgress?: (progress: InjectProgress) => void;
    /** Gives the bootROM time to act before close() aborts the pending trigger. */
    readonly settle?: () => Promise<void>;
}

export interface InjectResult {
    /** The length of the device ID that was read; the ID itself is protocol state. */
    readonly deviceIdBytes: number;
    readonly chunks: number;
    readonly writtenBytes: number;
    readonly urbStatus: number;
}

/** How long the trigger gets before the device is closed. */
export const TRIGGER_SETTLE_MS = 1500;

const settleDefault = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, TRIGGER_SETTLE_MS));

/** One line for a person, per step of the upload. */
export function progressText(progress: InjectProgress): string {
    switch (progress.phase) {
        case 'device-id':
            return t('Reading the device ID…');
        case 'upload':
            return fmt(t('Uploading chunk {done} of {total}…'), {
                done: String(progress.done),
                total: String(progress.total),
            });
        case 'trigger':
            return t('Triggering the payload…');
    }
}

/**
 * Sends one payload to the console.
 *
 * The core builds the envelope and writes it chunk by chunk; this function
 * only counts what went out, triggers the stack copy and closes the device.
 */
export async function injectPayload(
    device: RcmUsbDevice,
    payload: Uint8Array,
    options: InjectOptions = {},
): Promise<InjectResult> {
    if (!isRcmDevice(device)) {
        throw new UsageError(t('The selected device is not a Nintendo Switch in RCM mode.'));
    }
    const envelope = buildEnvelope(payload);
    const total = transferChunkCount(envelope);
    const onProgress = options.onProgress ?? (() => undefined);
    const connection = new WebUsbRcm(device);
    await connection.open();
    try {
        onProgress({ phase: 'device-id', done: 0, total });
        const deviceId = await connection.readDeviceId();
        let sent = 0;
        const counted: RcmConnection = {
            readDeviceId: () => connection.readDeviceId(),
            trigger: (length) => connection.trigger(length),
            writeChunk: async (data) => {
                await connection.writeChunk(data);
                sent += 1;
                onProgress({ phase: 'upload', done: sent, total });
            },
        };
        const writtenBytes = await uploadEnvelope(counted, envelope);
        onProgress({ phase: 'trigger', done: total, total });
        const urbStatus = await connection.trigger(STACK_COPY_LENGTH);
        await (options.settle ?? settleDefault)();
        return { deviceIdBytes: deviceId.length, chunks: total, writtenBytes, urbStatus };
    } finally {
        await connection.close();
    }
}
