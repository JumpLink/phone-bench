// What a try of a self-built boot image means: the USB events, the word for the result, the kept log.
//
// A phone that starts a foreign kernel says nothing by itself. All a computer sees is what comes and
// goes on the cable, so the result is read from that.

import { UsageError } from '../errors.js';
import { usbIdText } from '../guide/modes.js';
import { _, fmt } from '../i18n.js';
import { InstallError } from '../systems/errors.js';
import { cleanText } from '../systems/report.js';
import type { PhoneModel } from '../systems/types.js';
import type { BootFinding } from './boot-image.js';
import { cleanFact } from './capture.js';

/** What a person agrees to. */
export interface TryPlan {
    readonly model: PhoneModel;
    readonly port: string;
    /** The absolute path of the image. */
    readonly image: string;
    readonly sha256: string;
    /** The id of the capture the image was checked against. */
    readonly capture: string;
    readonly findings: readonly BootFinding[];
    /** The data that exists only in this phone is saved on this computer. */
    readonly backedUp: boolean;
}

/** It names the content of the image: one that was built anew needs a new yes. */
export const tryConfirmation = ({ model, port, sha256 }: TryPlan): string =>
    `TRY ${sha256.slice(0, 10)} ON ${model.codename} AT ${port}`;

export function requireTryConfirmation(plan: TryPlan, given: string | undefined): void {
    if (given === tryConfirmation(plan)) return;
    throw new UsageError(
        fmt(_("the image can erase the phone, so the start must be confirmed with '{phrase}'"), {
            phrase: tryConfirmation(plan),
        }),
    );
}

/** Ends a try before the phone is touched when the image cannot start. */
export function requireStartable(findings: readonly BootFinding[]): void {
    const reasons = findings.filter(({ kind }) => kind === 'stop').map(({ text }) => text);
    if (reasons.length === 0) return;
    throw new InstallError(
        fmt(_('this image will not start on this phone: {reasons}'), { reasons: reasons.join(' ') }),
    );
}

/** The device in the socket of the phone. */
export interface SocketDevice {
    readonly vendorId: number;
    readonly productId: number;
    readonly product: string;
    readonly serial: string;
    /** Changes with every plug, so a device that left and came back between two looks is seen. */
    readonly place: string;
}

/** One change in the socket. Without an id the phone left the bus. */
export interface UsbEvent {
    /** Since the bootloader took the image. */
    readonly seconds: number;
    readonly id?: string;
    readonly product?: string;
}

/** The product text; a gadget can repeat its serial there. A plain word such as `Linux` is no serial. */
function productText({ product, serial }: SocketDevice, secrets: readonly string[]): string {
    const own = /\d/.test(serial) ? [serial] : [];
    return cleanText(product, [...secrets, ...own]).replace(/\p{Cc}/gu, '?');
}

/** The change from one look to the next, or undefined when it is the same device. */
export function usbChange(
    before: SocketDevice | undefined,
    now: SocketDevice | undefined,
    seconds: number,
    secrets: readonly string[] = [],
): UsbEvent | undefined {
    if (before?.place === now?.place) return undefined;
    if (now === undefined) return { seconds };
    const product = productText(now, secrets);
    return { seconds, id: usbIdText(now), ...(product !== '' && { product }) };
}

/** What is in the socket when the watch ends. */
export type TryEnd = 'bootloader' | 'android' | 'crashed' | 'system' | 'nothing';

/**
 * `refused`: the bootloader did not start it. `runs`: a system of the image is on the cable.
 * `came back`: it started and ended. `silent`: nothing is on the cable.
 */
export type TryResult = 'refused' | 'runs' | 'came back' | 'silent';

/** A bootloader that refuses an image is back after 6 s. A kernel that crashes needs longer. */
const REFUSED_SECONDS = 15;

export function tryResult(end: TryEnd, events: readonly UsbEvent[]): TryResult {
    if (end === 'nothing') return 'silent';
    if (end === 'system') return 'runs';
    if (end !== 'bootloader') return 'came back';
    const last = events.at(-1);
    const others = events.some(({ id }) => id !== undefined && id !== last?.id);
    return (last?.seconds ?? 0) <= REFUSED_SECONDS && !others ? 'refused' : 'came back';
}

/** What the result means and what to do next. */
export function tryHint(result: TryResult): string {
    switch (result) {
        case 'refused':
            return _(
                'The bootloader refused the image, and the phone is in its bootloader. Hold Power until it restarts into its system.',
            );
        case 'runs':
            return _(
                'Something started from the image and is on the USB cable. A restart brings the installed system back.',
            );
        case 'came back':
            return _('The image did not stay: the phone left it by itself.');
        case 'silent':
            return _(
                'Nothing is on the USB cable. The image may run without USB, or it hangs: look at the screen. Hold Power until the phone restarts into its system.',
            );
    }
}

/** What a kernel kept over a restart. `pmsg` is left out: it is the log of the apps. */
export const isKeptLog = (name: string): boolean => /^(?:console|dmesg)-ramoops(?:-\d+)?$/.test(name);

/** The values that name one phone in the command line a kernel logs. */
const OWN_VALUE = /(?<![\w.])androidboot\.(?:\w*serial\w*|cpuid|chipid)\s*=\s*"?([^\s"\0]{6,})/gi;

/** A kept log without what names this one phone: also where a value is repeated without its name. */
export function cleanKeptLog(text: string, secrets: readonly string[] = []): string {
    const values = [...text.matchAll(OWN_VALUE)]
        .map(([, value = '']) => value)
        .filter((value) => /\d/.test(value));
    // Drivers print the same number without `0x`.
    const bare = values.map((value) => value.replace(/^0x/i, '')).filter(({ length }) => length >= 6);
    return cleanFact('kernel-log.txt', text, [...new Set([...secrets, ...values, ...bare])]);
}

/**
 * The line a kernel names itself with, from its log or from `/proc/version`. Cleaned, because the line in
 * a capture is: `me@pc.example` in one and `<mail>` in the other would be two kernels.
 */
export function kernelLine(text: string): string | undefined {
    const line = /Linux version \S[^\r\n]*/.exec(text)?.[0].trim();
    return line === undefined ? undefined : cleanText(line);
}

/** One try, as it is stored. It names a model and no single phone. */
export interface BootTry {
    readonly codename: string;
    readonly createdAt: string;
    /** The file name of the image. */
    readonly image: string;
    readonly sha256: string;
    readonly capture: string;
    readonly result: TryResult;
    /** The words of a bootloader that refused. */
    readonly said?: string;
    /** How long the bench watched. */
    readonly seconds: number;
    readonly usb: readonly UsbEvent[];
    readonly findings: readonly BootFinding[];
    /** The files of the kept log beside this record. */
    readonly logs: readonly string[];
    readonly notes: readonly string[];
}

/** A kept log that was fetched later. */
export type FetchedLog = Pick<BootTry, 'codename' | 'createdAt' | 'logs' | 'notes'>;
