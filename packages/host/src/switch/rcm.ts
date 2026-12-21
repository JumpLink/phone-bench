// The RCM side of the host: find the console on the USB bus, open it through
// WebUSB and run the injection under the device lease.
//
// The protocol is in @phone-bench/core; this module is the machine: sysfs,
// the usbdevfs node behind WebUSB, the payload file and the lease.

import GLib from 'gi://GLib';
import type { USBDevice } from '@gjsify/webusb';
import {
    closeSync,
    fstatSync,
    openSync,
    readFileSync,
    readSync,
    readdirSync,
    readlinkSync,
    realpathSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

import {
    DEFAULT_RCM_WAIT_SECONDS,
    MAX_PAYLOAD_BYTES,
    RCM_PRODUCT,
    RCM_VENDOR,
    SEND_CHUNK_SIZE,
    STACK_COPY_LENGTH,
    SUPPORTED_CONTROLLERS,
    USB_TIMEOUT_MS,
    _,
    BenchError,
    UsageError,
    applyHekateBootConfig,
    buildEnvelope,
    deviceId,
    fmt,
    hekateBootConfig,
    normalizeExpectedSha256,
    requirePayloadSha256,
    selectDevice,
    sha256Hex,
    transferChunkCount,
    uploadEnvelope,
    waitForRcmDevice,
} from '@phone-bench/core';
import type { RcmConnection, RcmTarget, WaitRecord } from '@phone-bench/core';

import { withLease } from '../lease.js';
import { findUsbDevice, SYSFS_USB } from '../sysfs-usb.js';

const DEVICE_NAME = /^[0-9]+(?:-[0-9]+)?(?:\.[0-9]+)*$/;
const CHAR_DEVICE = /^([0-9]+):([0-9]+)$/;

/** One RCM console on this machine: the pure identity plus the sysfs facts the USB open needs. */
export interface RcmDevice extends RcmTarget {
    /** The sysfs directory of the device. */
    readonly sysfsPath: string;
    /** The character device major and minor of its usbdevfs node. */
    readonly charDevice: readonly [number, number];
}

function readText(path: string): string {
    return readFileSync(path, 'utf8').trim();
}

function readInt(path: string, base: number = 10): number {
    return Number.parseInt(readText(path), base);
}

function parseCharDevice(value: string): [number, number] {
    const match = CHAR_DEVICE.exec(value);
    if (match === null) throw new Error('invalid character device number');
    return [Number(match[1]), Number(match[2])];
}

/** Finds the host-controller driver in the USB device's ancestor chain. */
export function controllerDriver(sysfsPath: string): string | null {
    let resolved: string;
    try {
        resolved = realpathSync(sysfsPath);
    } catch {
        return null;
    }
    for (let ancestor: string | undefined = resolved; ancestor !== undefined; ancestor = parentOf(ancestor)) {
        for (const link of [join(ancestor, 'device', 'driver'), join(ancestor, 'driver')]) {
            let name: string;
            try {
                name = basename(readlinkSync(link));
            } catch {
                continue;
            }
            if (SUPPORTED_CONTROLLERS.has(name)) return name;
        }
        if (ancestor === '/') break;
    }
    return null;
}

function parentOf(path: string): string | undefined {
    const parent = dirname(path);
    return parent === path ? undefined : parent;
}

/** Reads RCM devices without opening USB or changing device state. */
export function discoverRcmDevices(root: string = SYSFS_USB): RcmDevice[] {
    let entries: string[];
    try {
        entries = readdirSync(root).sort();
    } catch (error) {
        throw new BenchError(
            fmt(_('cannot read the USB device inventory at {path}: {error}'), {
                path: root,
                error: (error as Error).message,
            }),
        );
    }
    const devices: RcmDevice[] = [];
    const seen = new Set<string>();
    for (const name of entries) {
        if (name.includes(':') || !DEVICE_NAME.test(name)) continue;
        const path = join(root, name);
        let vendor: number;
        try {
            vendor = readInt(join(path, 'idVendor'), 16);
        } catch {
            continue;
        }
        if (vendor !== RCM_VENDOR) continue;

        let device: RcmDevice;
        try {
            const product = readInt(join(path, 'idProduct'), 16);
            if (product !== RCM_PRODUCT) continue;
            const bus = readInt(join(path, 'busnum'));
            const address = readInt(join(path, 'devnum'));
            const portPath = readText(join(path, 'devpath'));
            const charDevice = parseCharDevice(readText(join(path, 'dev')));
            if (!DEVICE_NAME.test(portPath)) throw new Error('invalid USB port path');
            if (!(bus >= 1 && bus <= 255 && address >= 1 && address <= 255)) {
                throw new Error('invalid USB bus or device number');
            }
            device = {
                sysfsName: name,
                sysfsPath: path,
                portPath,
                bus,
                address,
                vendor,
                product,
                controller: controllerDriver(path),
                charDevice,
            };
        } catch {
            throw new BenchError(
                fmt(
                    _(
                        'found an RCM USB device with incomplete sysfs data at {path}; refusing to choose a target',
                    ),
                    { path },
                ),
            );
        }
        const identity = deviceId(device);
        if (seen.has(identity)) {
            throw new BenchError(fmt(_('duplicate RCM device identity: {id}'), { id: identity }));
        }
        seen.add(identity);
        devices.push(device);
    }
    return devices.sort((left, right) => {
        const a = deviceId(left);
        const b = deviceId(right);
        return a < b ? -1 : a > b ? 1 : 0;
    });
}

/** Refuses a console on a controller the URB path does not support, reading the chain fresh. */
export function requireSupportedController(device: RcmDevice): void {
    const controller = controllerDriver(device.sysfsPath);
    if (controller !== null && SUPPORTED_CONTROLLERS.has(controller)) return;
    throw new BenchError(
        fmt(
            _(
                'RCM injection needs an xHCI or dwc_otg USB controller; this device uses {controller}. Try a USB 3 port.',
            ),
            { controller: controller ?? _('an unknown controller') },
        ),
    );
}

/** The record a scan prints: identity plus who leases it. */
export function deviceRecord(device: RcmDevice): Record<string, unknown> {
    return {
        device_id: deviceId(device),
        usb_path: device.sysfsName,
        port_path: device.portPath,
        usb: `${device.vendor.toString(16).padStart(4, '0')}:${device.product.toString(16).padStart(4, '0')}`,
        bus: device.bus,
        address: device.address,
        controller: device.controller,
    };
}

/** The RCM protocol over one WebUSB device: endpoint 1 in and out, the control trigger. */
export class WebUsbRcm implements RcmConnection {
    private readonly device: USBDevice;
    private readonly timeoutMs: number;

    constructor(device: USBDevice, timeoutMs: number = USB_TIMEOUT_MS) {
        if (!(timeoutMs >= 100 && timeoutMs <= 10_000)) {
            throw new UsageError(_('USB timeout must be between 100 and 10000 milliseconds'));
        }
        this.device = device;
        this.timeoutMs = timeoutMs;
    }

    /** Opens the device and claims the RCM interface; the caller closes it. */
    async open(): Promise<void> {
        await this.device.open();
        try {
            await this.device.claimInterface(0);
        } catch (error) {
            await this.device.close().catch(() => undefined);
            throw new BenchError(
                fmt(_('cannot claim the RCM USB interface: {error}'), {
                    error: (error as Error).message,
                }),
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
        const result = await this.device.transferIn(1, 16);
        if (result.status !== 'ok') {
            throw new BenchError(fmt(_('RCM USB transfer failed: {status}'), { status: result.status }));
        }
        const data = result.data;
        const bytes =
            data === undefined
                ? new Uint8Array()
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        if (bytes.length !== 16) {
            throw new BenchError(
                fmt(_('RCM returned a short device ID: {got} of 16 bytes'), { got: bytes.length }),
            );
        }
        // The ID is protocol state, not a stable workbench identity. Do not log it.
        return bytes;
    }

    async writeChunk(data: Uint8Array): Promise<void> {
        if (!(data.length > 0 && data.length <= SEND_CHUNK_SIZE)) {
            throw new UsageError(_('RCM chunks must contain 1 to 4096 bytes'));
        }
        const result = await this.device.transferOut(1, new Uint8Array(data));
        if (result.status !== 'ok') {
            throw new BenchError(fmt(_('RCM USB transfer failed: {status}'), { status: result.status }));
        }
        if (result.bytesWritten !== data.length) {
            throw new BenchError(
                fmt(_('short RCM write: {written} of {size} bytes'), {
                    written: result.bytesWritten,
                    size: data.length,
                }),
            );
        }
    }

    async trigger(length: number): Promise<number> {
        if (length !== STACK_COPY_LENGTH) {
            throw new UsageError(fmt(_('invalid RCM stack-copy length: {length}'), { length }));
        }
        // The setup packet the bootROM's stack-copy path expects: bmRequestType
        // 0x82 (endpoint, standard, IN), bRequest 0 (GET_STATUS), wValue 0,
        // wIndex 0 (endpoint 0), wLength 0x7000. The transfer is submitted and
        // abandoned, as the Python URB was.
        const answer = await this.device.controlTransferInAbort(
            {
                requestType: 'standard',
                recipient: 'endpoint',
                request: 0,
                value: 0,
                index: 0,
                timeout: this.timeoutMs,
            },
            length,
        );
        return answer.status;
    }
}

/** The connection a run uses; a test hands over a fake. */
export type RcmConnectionFactory = (
    device: RcmDevice,
    timeoutMs: number,
) => Promise<RcmConnection & { close(): Promise<void> }>;

/** Opens the one WebUSB device behind the selected sysfs device. */
async function openRcmConnection(device: RcmDevice, timeoutMs: number): Promise<WebUsbRcm> {
    const usbDevice = await findUsbDevice({
        name: device.sysfsName,
        path: device.sysfsPath,
        vendorId: device.vendor,
        productId: device.product,
        bus: device.bus,
        address: device.address,
        serial: '',
        manufacturer: '',
        product: '',
    });
    const connection = new WebUsbRcm(usbDevice, timeoutMs);
    await connection.open();
    return connection;
}

/** The stat a payload read compares before and after, as a seam for a test. */
export interface PayloadStat {
    readonly dev: bigint;
    readonly ino: bigint;
    readonly size: bigint;
    readonly mtimeNs: bigint;
    readonly ctimeNs: bigint;
    readonly mode: bigint;
}

const REGULAR = 0o170000n;
const FILE = 0o100000n;

function defaultStat(fd: number): PayloadStat {
    const stat = fstatSync(fd, { bigint: true });
    return {
        dev: stat.dev,
        ino: stat.ino,
        size: stat.size,
        mtimeNs: stat.mtimeNs,
        ctimeNs: stat.ctimeNs,
        mode: stat.mode,
    };
}

/** Reads one stable regular file and rejects empty or oversized payloads. */
export function readPayload(path: string, stat: (fd: number) => PayloadStat = defaultStat): Uint8Array {
    let fd: number;
    try {
        fd = openSync(path, 'r');
    } catch (error) {
        throw new UsageError(
            fmt(_('cannot open payload {path}: {error}'), { path, error: (error as Error).message }),
        );
    }
    try {
        const before = stat(fd);
        if ((before.mode & REGULAR) !== FILE) {
            throw new UsageError(fmt(_('payload is not a regular file: {path}'), { path }));
        }
        if (before.size === 0n) throw new UsageError(fmt(_('payload is empty: {path}'), { path }));
        if (before.size > BigInt(MAX_PAYLOAD_BYTES)) {
            throw new UsageError(
                fmt(_('payload is {size} bytes; the workbench limit is {limit} bytes'), {
                    size: before.size.toString(),
                    limit: MAX_PAYLOAD_BYTES,
                }),
            );
        }
        const buffer = new Uint8Array(MAX_PAYLOAD_BYTES + 1);
        let length = 0;
        for (;;) {
            const got = readSync(fd, buffer, length, buffer.length - length, null);
            if (got === 0) break;
            length += got;
            if (length >= buffer.length) break;
        }
        const after = stat(fd);
        const identity = (value: PayloadStat): string =>
            [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(':');
        if (identity(before) !== identity(after) || BigInt(length) !== before.size) {
            throw new BenchError(fmt(_('payload changed while it was being read: {path}'), { path }));
        }
        return buffer.slice(0, length);
    } finally {
        closeSync(fd);
    }
}

/** The verified file and the bytes to send. */
export interface PreparedPayload {
    /** The file as it was read. */
    readonly payload: Uint8Array;
    /** The bytes to upload: the payload, or the payload with hekate's boot config. */
    readonly sent: Uint8Array;
}

/**
 * Reads and verifies a payload.
 *
 * The pin covers the file as released, so the boot config is written only
 * after the hash check passed.
 */
export function preparePayload(
    path: string,
    expected: string | undefined,
    hekateEntryId: string | undefined,
    hekateUms: string | undefined,
): PreparedPayload {
    const payload = readPayload(path);
    requirePayloadSha256(payload, expected);
    if (hekateEntryId === undefined && hekateUms === undefined) return { payload, sent: payload };
    const config = hekateBootConfig(hekateEntryId, hekateUms);
    return { payload, sent: applyHekateBootConfig(payload, config) };
}

/** The payload facts a dry run and a real run both report. */
export function payloadRecord(
    path: string,
    payload: Uint8Array,
    envelope: Uint8Array,
): Record<string, unknown> {
    const chunks = transferChunkCount(envelope);
    return {
        payload: path,
        payload_bytes: payload.length,
        payload_sha256: sha256Hex(payload),
        envelope_bytes: envelope.length,
        usb_chunks: chunks,
        written_bytes: chunks * SEND_CHUNK_SIZE,
        max_envelope_bytes: 192 * 1024,
        max_payload_bytes: MAX_PAYLOAD_BYTES,
    };
}

/** The boot choice in the JSON answer. */
export function hekateBootRecord(
    entryId: string | undefined,
    ums: string | undefined,
): Record<string, string> {
    return entryId !== undefined ? { entry_id: entryId } : { ums: String(ums) };
}

/** Validates a payload and builds its envelope without opening USB. */
export function dryRunRecord(
    path: string,
    expectedSha256?: string,
    hekateEntryId?: string,
    hekateUms?: string,
): Record<string, unknown> {
    const expected = normalizeExpectedSha256(expectedSha256);
    const { payload, sent } = preparePayload(path, expected, hekateEntryId, hekateUms);
    const envelope = buildEnvelope(sent);
    const record: Record<string, unknown> = { dry_run: true, ...payloadRecord(path, payload, envelope) };
    if (expected !== undefined) record.expected_sha256 = expected;
    if (sent !== payload) record.hekate_boot = hekateBootRecord(hekateEntryId, hekateUms);
    return record;
}

/** How a run is configured; every machine part has a seam for a test. */
export interface InjectionOptions {
    deviceId?: string;
    port?: string;
    purpose?: string;
    timeoutMs?: number;
    connectionFactory?: RcmConnectionFactory;
    waitTimeout?: number;
    expectedSha256?: string;
    clock?: () => number;
    sleep?: (seconds: number) => void;
    hekateEntryId?: string;
    hekateUms?: string;
    discover?: () => RcmDevice[];
}

/** Uploads the envelope and triggers it, under the console's lease. */
export async function runInjection(
    path: string,
    options: InjectionOptions = {},
): Promise<Record<string, unknown>> {
    const expected = normalizeExpectedSha256(options.expectedSha256);
    const { payload, sent } = preparePayload(path, expected, options.hekateEntryId, options.hekateUms);
    const envelope = buildEnvelope(sent);
    const discover = options.discover ?? (() => discoverRcmDevices());
    const purpose = options.purpose ?? 'switch-rcm-payload';
    const timeoutMs = options.timeoutMs ?? USB_TIMEOUT_MS;
    const factory = options.connectionFactory ?? openRcmConnection;
    let waitRecord: WaitRecord | undefined;
    let selected: RcmDevice;
    if (options.waitTimeout === undefined) {
        selected = selectDevice(discover(), { deviceId: options.deviceId, port: options.port });
    } else {
        const waited = waitForRcmDevice({
            deviceId: options.deviceId,
            port: options.port,
            timeoutSeconds: options.waitTimeout,
            discover,
            clock: options.clock ?? (() => GLib.get_monotonic_time() / 1e6),
            sleep: options.sleep ?? sleepSeconds,
            requireController: requireSupportedController,
        });
        selected = waited.device;
        waitRecord = waited.record;
    }
    requireSupportedController(selected);

    let written = 0;
    let triggerStatus = 0;
    let current: RcmDevice | undefined;
    await withLease(deviceId(selected), purpose, async () => {
        // Re-scan after taking the lease. A replug to another port or a second RCM
        // device must abort instead of redirecting an already-approved operation.
        current = selectDevice(discover(), { deviceId: deviceId(selected) });
        requireSupportedController(current);
        const connection = await factory(current, timeoutMs);
        try {
            await connection.readDeviceId();
            written = await uploadEnvelope(connection, envelope);
            triggerStatus = await connection.trigger(STACK_COPY_LENGTH);
        } finally {
            await connection.close();
        }
    });

    const record: Record<string, unknown> = {
        trigger_accepted: true,
        target: deviceRecord(current as RcmDevice),
        written_bytes: written,
        urb_status: triggerStatus,
        ...payloadRecord(path, payload, envelope),
    };
    if (waitRecord !== undefined) record.wait = waitRecord;
    if (expected !== undefined) record.expected_sha256 = expected;
    if (sent !== payload) record.hekate_boot = hekateBootRecord(options.hekateEntryId, options.hekateUms);
    return record;
}

/** The default wait, as the CLI uses it. */
export const defaultWaitSeconds = DEFAULT_RCM_WAIT_SECONDS;

/** The synchronous pause of a wait, on the GLib clock. */
export function sleepSeconds(seconds: number): void {
    GLib.usleep(Math.max(0, Math.round(seconds * 1_000_000)));
}
