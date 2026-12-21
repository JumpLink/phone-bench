// The console on the USB bus: Sphaira's USB screen and hekate's bench gadget.

import GLib from 'gi://GLib';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import {
    BenchControlError,
    NYX_ENDPOINT,
    NYX_INTERFACE,
    NYX_PRODUCT_ID,
    NYX_REPLY_SIZE,
    NYX_VENDOR_ID,
    SPHAIRA_INTERFACE,
    SPHAIRA_PRODUCT_ID,
    SPHAIRA_VENDOR_ID,
    SphairaError,
    SphairaUsbLink,
    _,
    fmt,
    nyxActionLine,
    nyxCommand,
    nyxReplyLines,
    nyxStatus,
} from '@phone-bench/core';
import type { BulkEndpoints, NyxStatus } from '@phone-bench/core';

import { withLease } from '../lease.js';
import { findUsbDevice, listUsb } from '../sysfs-usb.js';
import type { BusDevice } from '../sysfs-usb.js';

/** The lease of the console on a port; the RCM tools use the same id for the same port. */
export const switchLeaseId = (device: BusDevice): string => `switch-${device.name.replaceAll('.', '_')}`;

const EACCES = 13;
const ENODEV = 19;
const ESHUTDOWN = 108;

/** Whether a USB failure is this errno. WebUSB hands on only the system's text for it, in the user's language. */
const isErrno = (error: unknown, errno: number): boolean =>
    error instanceof Error && error.message.endsWith(GLib.strerror(errno));

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export interface FoundSphaira {
    readonly device: BusDevice;
    readonly endpoints: BulkEndpoints;
}

function readEndpoints(device: BusDevice): BulkEndpoints | undefined {
    const directory = join(device.path, `${device.name}:1.${SPHAIRA_INTERFACE}`);
    const hexOf = (endpoint: string, attribute: string): number =>
        Number.parseInt(readFileSync(join(directory, endpoint, attribute), 'utf8').trim(), 16);
    try {
        const endpoints = readdirSync(directory)
            .filter((name) => name.startsWith('ep_'))
            .map((name) => ({
                address: hexOf(name, 'bEndpointAddress'),
                size: hexOf(name, 'wMaxPacketSize'),
            }));
        const input = endpoints.find(({ address }) => address & 0x80);
        const output = endpoints.find(({ address }) => !(address & 0x80));
        if (input === undefined || output === undefined) return undefined;
        return { input: input.address & 0x0f, output: output.address, packetSize: input.size };
    } catch {
        return undefined;
    }
}

/** The console in Sphaira's USB mode, once its interface is up. */
export function findSphaira(sysfs?: string): FoundSphaira | undefined {
    for (const device of listUsb(sysfs)) {
        if (device.vendorId !== SPHAIRA_VENDOR_ID || device.productId !== SPHAIRA_PRODUCT_ID) continue;
        const endpoints = readEndpoints(device);
        if (endpoints !== undefined) return { device, endpoints };
    }
    return undefined;
}

export interface Waiting {
    readonly sleep?: (ms: number) => Promise<void>;
    readonly clock?: () => number;
}

const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitForSphaira(
    seconds: number,
    sysfs?: string,
    { sleep = sleepMs, clock = Date.now }: Waiting = {},
): Promise<FoundSphaira> {
    const deadline = clock() + seconds * 1000;
    for (;;) {
        const found = findSphaira(sysfs);
        if (found !== undefined) return found;
        if (clock() >= deadline) {
            throw new SphairaError(
                fmt(
                    _(
                        "no console in Sphaira's USB mode (057e:3000) after {seconds} s: open its USB install or export screen",
                    ),
                    { seconds },
                ),
            );
        }
        await sleep(500);
    }
}

/** Opens the byte pipe to the console. */
export async function openSphaira({ device, endpoints }: FoundSphaira): Promise<SphairaUsbLink> {
    const usb = await findUsbDevice(device);
    // The device is on the bus a moment before udev grants access to it.
    for (let attempt = 1; ; attempt += 1) {
        try {
            await usb.open();
            break;
        } catch (error) {
            const denied = isErrno(error, EACCES);
            if (denied && attempt < 10) {
                await sleepMs(300);
                continue;
            }
            const hint = denied
                ? `: ${_("install the rules from 'phone-bench udev-rule' and reopen the USB screen")}`
                : '';
            throw new SphairaError(
                fmt(_('cannot open the console: {error}'), { error: message(error) }) + hint,
            );
        }
    }
    try {
        await usb.claimInterface(SPHAIRA_INTERFACE);
    } catch (error) {
        await usb.close();
        throw new SphairaError(
            fmt(_("cannot claim Sphaira's USB interface: {error}"), { error: message(error) }),
        );
    }
    return new SphairaUsbLink(usb, endpoints, {
        explain(error) {
            if (isErrno(error, ENODEV)) return _('the console left the USB bus');
            // Sphaira closes its endpoints when it rejects a file or the user leaves the screen.
            if (isErrno(error, ESHUTDOWN)) {
                return _('the console ended the exchange: see its screen for the reason');
            }
            return undefined;
        },
    });
}

/** hekate's bench gadget. */
export function findNyx(sysfs?: string): BusDevice {
    const found = listUsb(sysfs).find(
        (device) => device.vendorId === NYX_VENDOR_ID && device.productId === NYX_PRODUCT_ID,
    );
    if (found === undefined) {
        throw new BenchControlError(
            _('no bench control device (11ec:a7e3): hekate must be in its menu with bench_control=1'),
        );
    }
    return found;
}

/** One line to hekate and its reply, on a connection of their own. */
async function askNyx(line: string): Promise<string[]> {
    const usb = await findUsbDevice(findNyx());
    const step = async <T>(what: string, action: () => Promise<T>): Promise<T> => {
        try {
            return await action();
        } catch (error) {
            if ((error as { name?: string }).name === 'AbortError') {
                throw new BenchControlError(_('the console did not answer in time'));
            }
            throw new BenchControlError(`${what}: ${message(error)}`);
        }
    };
    await step(_('cannot open the console'), () => usb.open());
    try {
        await step(_('cannot claim the bench interface'), () => usb.claimInterface(NYX_INTERFACE));
        const failed = _('the USB transfer failed');
        await step(failed, () => usb.transferOut(NYX_ENDPOINT, new TextEncoder().encode(`${line}\n`)));
        const { data } = await step(failed, () => usb.transferIn(NYX_ENDPOINT, NYX_REPLY_SIZE));
        return data === undefined
            ? []
            : nyxReplyLines(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    } finally {
        // The console may already have left for the action it just acknowledged.
        await usb.releaseInterface(NYX_INTERFACE).catch(() => undefined);
        await usb.close().catch(() => undefined);
    }
}

export const readNyxStatus = (): Promise<NyxStatus> => nyxStatus(askNyx);

/** Sends an action that leaves the menu, under the lease of the console's port. */
export async function sendNyxCommand(action: string, id?: string): Promise<{ action: string; sent: true }> {
    nyxActionLine(action, id);
    return withLease(switchLeaseId(findNyx()), `phone-bench bench-command ${action}`, () =>
        nyxCommand(action, id, askNyx),
    );
}
