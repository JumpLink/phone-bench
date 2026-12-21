// The bench channel of our Sphaira fork (JumpLink/sphaira, branch bench-control).
//
// The fork listens on TCP port 6100 of the console. The server greets with
// `SPHAIRA-BENCH 1 <nonce>`, the client answers `AUTH <mac>` where mac is the
// lowercase hex HMAC-SHA256 of the 32 ASCII nonce characters under a shared
// 32-byte key, and the server replies `OK {}` or `ERR {"error":"auth"}`. After
// that the client sends one request line per command and reads one line back:
// `OK <json object>` or `ERR <json object>`. One client is served at a time.

import { sha256Hex } from '../apple-dfu.js';
import { _, fmt } from '../i18n.js';
import { concatBytes, utf8 } from '../xiaomi/digest.js';
import { BenchChannelError, BenchReplyError } from './errors.js';

export const BENCH_PORT = 6100;
/** Where the console keeps its copy of the key, on the SD card. */
export const CONSOLE_KEY_PATH = '/config/sphaira/bench.key';
export const EXPORT_WHAT = ['all', 'application', 'patch', 'addon', 'datapatch'] as const;

const GREETING = /^SPHAIRA-BENCH 1 ([0-9a-f]{32})$/;
const TITLE_ID = /^[0-9A-Fa-f]{16}$/;
const KEY_HEX = /^[0-9a-fA-F]{64}$/;

const unhex = (text: string): Uint8Array =>
    Uint8Array.from({ length: text.length / 2 }, (_value, i) =>
        Number.parseInt(text.slice(i * 2, i * 2 + 2), 16),
    );

/** The key from the text of a key file, or `undefined`. The text never goes into a message. */
export function parseBenchKey(text: string): Uint8Array | undefined {
    const trimmed = text.trim();
    return KEY_HEX.test(trimmed) ? unhex(trimmed) : undefined;
}

/** HMAC-SHA256 (RFC 2104) of the nonce under the 32-byte key, as lowercase hex. */
export function benchMac(key: Uint8Array, nonce: string): string {
    const pad = (value: number): Uint8Array =>
        Uint8Array.from({ length: 64 }, (_value, i) => (key[i] ?? 0) ^ value);
    return sha256Hex(concatBytes(pad(0x5c), unhex(sha256Hex(concatBytes(pad(0x36), utf8(nonce))))));
}

/** The nonce of the server's greeting, or `undefined` when this is another server. */
export function greetingNonce(line: string): string | undefined {
    return GREETING.exec(line)?.[1];
}

const noArguments = (args: readonly string[]): readonly string[] => {
    if (args.length > 0) throw new BenchChannelError(_('this command takes no arguments'));
    return [];
};

const oneOf =
    (...allowed: readonly string[]) =>
    (args: readonly string[]): readonly string[] => {
        if (args.length !== 1 || !allowed.includes(args[0] as string)) {
            throw new BenchChannelError(
                fmt(_('the argument must be one of {allowed}'), { allowed: allowed.join(', ') }),
            );
        }
        return args;
    };

function exportArguments(args: readonly string[]): readonly string[] {
    const [title, what] = args;
    if (title === undefined || what === undefined || args.length !== 2) {
        throw new BenchChannelError(_('EXPORT takes a title id and what'));
    }
    if (!TITLE_ID.test(title)) {
        throw new BenchChannelError(
            fmt(_('not a title id (16 hex characters): {title}'), { title: JSON.stringify(title) }),
        );
    }
    if (!(EXPORT_WHAT as readonly string[]).includes(what)) {
        throw new BenchChannelError(
            fmt(_('what must be one of {allowed}, not {what}'), {
                allowed: EXPORT_WHAT.join(', '),
                what: JSON.stringify(what),
            }),
        );
    }
    return [title.toLowerCase(), what];
}

/** The only commands that are ever sent, with the check of their arguments. */
const COMMANDS: Readonly<Record<string, (args: readonly string[]) => readonly string[]>> = {
    PING: noArguments,
    STATUS: noArguments,
    TITLES: noArguments,
    EXPORT: exportArguments,
    INSTALL: oneOf('usb'),
    MTP: oneOf('on', 'off'),
    REBOOT: oneOf('payload'),
    QUIT: noArguments,
};

export function benchRequestLine(command: string, ...args: readonly string[]): string {
    const check = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
    if (check === undefined) {
        throw new BenchChannelError(
            fmt(_('refusing the command {command}: not on the allowlist'), {
                command: JSON.stringify(command),
            }),
        );
    }
    return [command, ...check(args)].join(' ');
}

/** The object of an `OK` line; an `ERR` line becomes a `BenchReplyError`. */
export function parseBenchReply(command: string, line: string): Record<string, unknown> {
    const malformed = (reason: string): BenchChannelError =>
        new BenchChannelError(fmt(_('malformed answer to {command}: {reason}'), { command, reason }));
    const space = line.indexOf(' ');
    const status = space < 0 ? line : line.slice(0, space);
    if (status !== 'OK' && status !== 'ERR') throw malformed(JSON.stringify(line.slice(0, 60)));
    let data: unknown;
    try {
        data = JSON.parse((space < 0 ? '' : line.slice(space + 1)) || '{}');
    } catch {
        throw malformed(`${_('not JSON')} (${JSON.stringify(line.slice(0, 60))})`);
    }
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
        throw malformed(_('not a JSON object'));
    }
    const fields = data as Record<string, unknown>;
    if (status === 'OK') return fields;
    const error = String(fields.error ?? 'unknown');
    throw new BenchReplyError(
        fmt(_('{command} failed on the console: {error}'), { command, error }),
        error,
        fields.result,
    );
}
