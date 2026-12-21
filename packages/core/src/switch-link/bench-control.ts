// hekate's USB bench control channel.
//
// Nyx (our fork, branch bench-control) offers a vendor-class gadget,
// 11ec:a7e3, while its menu runs and bench_control=1 is set. It takes one text
// line per transfer on bulk OUT 1 and answers with lines on bulk IN 1, the last
// one "OK ..." or "ERR ...". Horizon does not run then, so this works without
// SSH, without a jig and without anyone at the console.

import { _, fmt } from '../i18n.js';
import { BenchControlError } from './errors.js';

export const NYX_VENDOR_ID = 0x11ec;
export const NYX_PRODUCT_ID = 0xa7e3;
export const NYX_INTERFACE = 0;
/** The number of the bulk OUT and of the bulk IN endpoint. */
export const NYX_ENDPOINT = 1;
export const NYX_REPLY_SIZE = 4096;

/** hekate's BENCH_ID_MAX; the ini id= of a boot entry. */
const BOOT_ID = /^[A-Za-z0-9_-]{1,7}$/;

/** Actions that leave the menu: the console disconnects right after "OK". */
const ACTIONS = {
    boot: (id: string) => `BOOT ${id}`,
    ums: () => 'UMS SD',
    rcm: () => 'REBOOT RCM',
    poweroff: () => 'POWEROFF',
} as const;

export const NYX_ACTIONS = Object.keys(ACTIONS) as readonly (keyof typeof ACTIONS)[];

/** Sends one line and returns the lines of the reply. */
export type NyxTransport = (line: string) => Promise<string[]>;

const isStatus = (line: string): boolean => /^(?:OK|ERR)(?: |$)/.test(line);

/**
 * The lines of a reply.
 *
 * The first OK or ERR line ends a reply, and Nyx ends every line with a
 * newline, so the end is found in the text itself. That matters: the native
 * part of @gjsify/webusb 0.64.73 reports the length it asked for instead of the
 * length that arrived, and the bytes behind the reply are then stray memory.
 */
export function nyxReplyLines(data: Uint8Array): string[] {
    const lines: string[] = [];
    let line = '';
    for (const byte of data) {
        if (byte !== 0x0a) {
            line += byte < 0x80 ? String.fromCharCode(byte) : '�';
            continue;
        }
        line = line.replace(/\r$/, '');
        lines.push(line);
        if (isStatus(line)) return lines;
        line = '';
    }
    return line === '' ? lines : [...lines, line];
}

/** One command; answers the reply's data lines without the closing OK. */
async function request(line: string, transport: NyxTransport): Promise<string[]> {
    const lines = (await transport(line)).filter((entry) => entry !== '');
    const status = lines.pop();
    if (status === undefined) throw new BenchControlError(_('the console sent an empty reply'));
    if (status === 'OK') return lines;
    if (status.startsWith('OK ')) return [...lines, status.slice(3)];
    throw new BenchControlError(status.startsWith('ERR ') ? status.slice(4) : status);
}

export interface NyxStatus {
    readonly hekate: string;
    readonly info: string[];
    readonly entries: { readonly id: string; readonly title: string }[];
}

/** The version, the battery and the boot entries; all read-only. */
export async function nyxStatus(transport: NyxTransport): Promise<NyxStatus> {
    const ping = await request('PING', transport);
    const info = await request('INFO', transport);
    const entries = (await request('LIST', transport)).flatMap((line) => {
        const match = /^ENTRY (\S*) (.*)$/.exec(line);
        return match === null ? [] : [{ id: match[1] as string, title: match[2] as string }];
    });
    return { hekate: ping[0] ?? '', info, entries };
}

/** The protocol line of an action; refuses before anything reaches the console. */
export function nyxActionLine(action: string, id?: string): string {
    if (!Object.hasOwn(ACTIONS, action)) {
        throw new BenchControlError(fmt(_('unknown action {action}'), { action: JSON.stringify(action) }));
    }
    if (action === 'boot' && !BOOT_ID.test(id ?? '')) {
        throw new BenchControlError(_('boot needs an id of 1 to 7 letters, digits, - or _'));
    }
    return ACTIONS[action as keyof typeof ACTIONS](id ?? '');
}

export async function nyxCommand(
    action: string,
    id: string | undefined,
    transport: NyxTransport,
): Promise<{ action: string; sent: true }> {
    await request(nyxActionLine(action, id), transport);
    return { action, sent: true };
}
