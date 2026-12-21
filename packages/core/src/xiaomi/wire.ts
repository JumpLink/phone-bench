// The Xiaomi wire format: signed requests and decoded answers.
//
// WHAT THIS IS. Two APIs share one cipher and one style of signature:
//
//   - the unlock server (`unlock.update*.miui.com`): every POST parameter
//     is AES-encrypted, `sign` is an HMAC-SHA1 over them, and `signature`
//     is a SHA-1 over the whole chain plus the session key;
//   - the account API (`api.account.xiaomi.com/pass/v2/safe`): the same
//     cipher, but only `signature`, and `_*` parameters stay in clear.
//
// WHY IT MUST BE BYTE-EXACT. The server checks the signature and refuses
// without saying which byte was wrong. The tests therefore pin the output
// of `signRequest` against one captured from MiUnlockTool 1.7.5 with the
// network mocked, and the JSON of a nested `data` value is written the
// way Python's `json.dumps` writes it (spaces after `,` and `:`, ASCII
// escapes) because that is what the captured vector was made with.

import { base64Decode, base64Encode } from './base64.js';
import { aesCbcDecrypt, aesCbcEncrypt } from './aes.js';
import { fromUtf8, hex, hmacSha1, sha1, utf8 } from './digest.js';
import { XiaomiError } from './errors.js';

/** The prefix the account server puts in front of its JSON. */
export const START_PREFIX = '&&&START&&&';

/** The session id the unlock client uses. */
export const SID = 'unlockApi';

/** The service id of the account API that binds a phone number. */
export const PASSPORT_SID = 'passportapi';

/** The official client's version; the server refuses old ones (code 20035). */
export const CLIENT_VERSION = '7.6.727.43';

/** The user agent the official client sends. */
export const USER_AGENT = 'XiaomiPCSuite';

/** The HMAC key of the unlock server's `sign`; public in every open-source client. */
export const SIGN_KEY = utf8('2tBeoEyJTunmWUGq7bQH2Abn0k2NhhurOaqBfyxCuLVgn4AVj7swcawe53uDUno');

/** The unlock server of each data-centre zone. */
export const ZONES = {
    Singapore: 'https://unlock.update.intl.miui.com',
    China: 'https://unlock.update.miui.com',
    India: 'https://in-unlock.update.intl.miui.com',
    Russia: 'https://ru-unlock.update.intl.miui.com',
    Europe: 'https://eu-unlock.update.intl.miui.com',
} as const;

/** The zones the unlock server is served from. */
export type Zone = keyof typeof ZONES;

/** The account region codes that map to the European server. */
export const EUROPE = new Set(
    'AT BE BG HR CY CZ DK EE FI FR DE EL GR HU IS IE IT LV LI LT LU MT NL NO PL PT RO SK SI ES SE UK GB'.split(
        ' ',
    ),
);

/** The answer code that says the waiting period still runs. */
export const CODE_WAITING = 20036;
/** The answer code for a wrong account name or password. */
export const CODE_BAD_CREDENTIALS = 70016;
/** The answer code that asks for a CAPTCHA. */
export const CODE_CAPTCHA = 87001;
/** The answer code for a wrong or expired SMS/e-mail code. */
export const CODE_WRONG_TICKET = 70014;
/** The answer code for too many codes sent. */
export const CODE_TOO_MANY_TICKETS = 70022;

/**
 * The zone for an account region.
 *
 * The region is what the account says about itself; an unknown region goes
 * to Singapore, which is the international default. `undefined` stays
 * `undefined`: the caller has to ask for `--zone` rather than guess.
 */
export function zoneForRegion(region: string | null | undefined): Zone | undefined {
    if (region === null || region === undefined || region === '') return undefined;
    const upper = region.toUpperCase();
    if (upper === 'CN') return 'China';
    if (upper === 'IN') return 'India';
    if (upper === 'RU') return 'Russia';
    return EUROPE.has(upper) ? 'Europe' : 'Singapore';
}

/** Encrypts one value for the wire: base64(AES-CBC(text)). */
export function encryptValue(value: string, key: Uint8Array): string {
    return base64Encode(aesCbcEncrypt(utf8(value), key));
}

/**
 * Serialises a value the way Python's `json.dumps` does.
 *
 * The separators are `", "` and `": "`, and non-ASCII characters become
 * `\uXXXX` escapes. The captured MiUnlockTool vector was made with that
 * serialiser, so this one has to agree with it byte for byte. One gap: a
 * whole float prints as `1`, where Python prints `1.0`; no request carries one.
 */
export function pythonJson(value: unknown): string {
    if (value === null) return 'null';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            if (Number.isNaN(value)) return 'NaN';
            return value > 0 ? 'Infinity' : '-Infinity';
        }
        return String(value);
    }
    if (typeof value === 'string') return pythonString(value);
    if (Array.isArray(value)) return `[${value.map(pythonJson).join(', ')}]`;
    if (typeof value === 'object') {
        const entries = Object.entries(value as Record<string, unknown>);
        return `{${entries.map(([key, item]) => `${pythonString(key)}: ${pythonJson(item)}`).join(', ')}}`;
    }
    throw new XiaomiError(`cannot serialise a ${typeof value} as JSON`);
}

function pythonString(text: string): string {
    let out = '"';
    for (const character of text) {
        const code = character.codePointAt(0) as number;
        if (character === '"') out += '\\"';
        else if (character === '\\') out += '\\\\';
        else if (character === '\n') out += '\\n';
        else if (character === '\r') out += '\\r';
        else if (character === '\t') out += '\\t';
        else if (character === '\b') out += '\\b';
        else if (character === '\f') out += '\\f';
        else if (code < 0x20) out += `\\u${code.toString(16).padStart(4, '0')}`;
        else if (code < 0x80) out += character;
        else if (code <= 0xffff) out += `\\u${code.toString(16).padStart(4, '0')}`;
        else {
            const shifted = code - 0x10000;
            const high = 0xd800 + (shifted >> 10);
            const low = 0xdc00 + (shifted & 0x3ff);
            out += `\\u${high.toString(16).padStart(4, '0')}\\u${low.toString(16).padStart(4, '0')}`;
        }
    }
    return `${out}"`;
}

/**
 * The POST parameters for `path`: every value encrypted, plus `sign` and `signature`.
 *
 * The caller's object is not changed: the `sid` and the encoded `data`
 * belong to the copy this makes.
 */
export function signRequest(
    path: string,
    params: Record<string, unknown>,
    ssecurity: string,
): Record<string, string> {
    const key = base64Decode(ssecurity);
    const raw: Record<string, string> = {};
    for (const [name, value] of Object.entries(params)) raw[name] = String(value);
    raw.sid = 'miui_unlocktool_client';
    if ('data' in raw) {
        raw.data = base64Encode(utf8(pythonJson(params.data)));
    }
    const order = Object.keys(raw).sort();
    const signString = `POST\n${path}\n${order.map((name) => `${name}=${raw[name]}`).join('&')}`;
    const digest = utf8(hex(hmacSha1(SIGN_KEY, utf8(signString))));
    const sign = base64Encode(aesCbcEncrypt(digest, key));
    const encrypted: Record<string, string> = {};
    for (const name of order) encrypted[name] = encryptValue(raw[name] as string, key);
    const chain = order.map((name) => `${name}=${encrypted[name]}`).concat([`sign=${sign}`, ssecurity]);
    const signature = base64Encode(sha1(utf8(`POST&${path}&${chain.join('&')}`)));
    return { ...encrypted, sign, signature };
}

/**
 * Reads the unlock server's answer: base64 -> AES -> base64 -> JSON.
 *
 * The result must be an object with a `code`; anything else is an error,
 * because a caller that reads `code` from a half-decoded answer would take
 * a wrong branch.
 */
export function decodeResponse(text: string, ssecurity: string): Record<string, unknown> {
    const key = base64Decode(ssecurity);
    let answer: unknown;
    try {
        const inner = base64Decode(fromUtf8(aesCbcDecrypt(base64Decode(text.trim()), key)));
        answer = JSON.parse(fromUtf8(inner));
    } catch {
        throw new XiaomiError("the unlock server's answer could not be read");
    }
    if (answer === null || typeof answer !== 'object' || Array.isArray(answer) || !('code' in answer)) {
        throw new XiaomiError("the unlock server's answer has no result code");
    }
    return answer as Record<string, unknown>;
}

/**
 * The POST form for `url` of the account API.
 *
 * Every value is encrypted except the ones whose name starts with `_`
 * (the server reads those in clear), and `signature` is the SHA-1 over the
 * encrypted values plus the session key.
 */
export function signPassport(
    url: string,
    params: Record<string, unknown>,
    ssecurity: string,
): Record<string, string> {
    const key = base64Decode(ssecurity);
    const sent: Record<string, string> = {};
    for (const [name, value] of Object.entries(params)) {
        if (value === null || value === undefined || value === '') continue;
        sent[name] = name.startsWith('_') ? String(value) : encryptValue(String(value), key);
    }
    const path = urlPath(url);
    const chain = [
        'POST',
        path,
        ...Object.keys(sent)
            .sort()
            .map((name) => `${name}=${sent[name]}`),
        ssecurity,
    ];
    sent.signature = base64Encode(sha1(utf8(chain.join('&'))));
    return sent;
}

/**
 * Reads the account API's answer: base64 -> AES -> JSON, or plain JSON.
 *
 * An error page of the account server answers with plain JSON, so that
 * shape is accepted as it is; the prefix is optional.
 */
export function decodePassport(text: string, ssecurity: string): Record<string, unknown> {
    let trimmed = text.trim();
    if (trimmed.startsWith(START_PREFIX)) trimmed = trimmed.slice(START_PREFIX.length);
    let answer: unknown;
    try {
        answer = JSON.parse(trimmed);
    } catch {
        try {
            answer = JSON.parse(fromUtf8(aesCbcDecrypt(base64Decode(trimmed), base64Decode(ssecurity))));
        } catch {
            answer = undefined;
        }
    }
    if (answer === null || typeof answer !== 'object' || Array.isArray(answer) || !('code' in answer)) {
        throw new XiaomiError("the account server's answer could not be read");
    }
    return answer as Record<string, unknown>;
}

/**
 * Parses an answer of the account server that may carry the prefix.
 *
 * The identity pages answer with and without it, so both are accepted; a
 * non-object is an error.
 */
export function lenientJson(text: string): Record<string, unknown> {
    let trimmed = text.trim();
    if (trimmed.startsWith(START_PREFIX)) trimmed = trimmed.slice(START_PREFIX.length);
    return asObject(trimmed);
}

/** Parses an answer of the account server that must carry the prefix. */
export function startJson(text: string): Record<string, unknown> {
    if (!text.startsWith(START_PREFIX)) {
        throw new XiaomiError('unexpected answer from account.xiaomi.com');
    }
    return asObject(text.slice(START_PREFIX.length));
}

function asObject(text: string): Record<string, unknown> {
    let answer: unknown;
    try {
        answer = JSON.parse(text);
    } catch {
        throw new XiaomiError('unexpected answer from account.xiaomi.com');
    }
    if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) {
        throw new XiaomiError('unexpected answer from account.xiaomi.com');
    }
    return answer as Record<string, unknown>;
}

/** The path of a URL, for the signature (the query is not signed). */
export function urlPath(url: string): string {
    const withoutScheme = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '');
    const withoutQuery = withoutScheme.split(/[?#]/, 1)[0] ?? '';
    return withoutQuery === '' ? '/' : withoutQuery;
}

/** The absolute form of a possibly relative URL of the account server. */
export const ACCOUNT = 'https://account.xiaomi.com';

/** Makes a relative account URL absolute; anything else is returned as it is. */
export function absoluteAccountUrl(url: unknown): string | undefined {
    if (typeof url !== 'string' || url === '') return undefined;
    return url.startsWith('/') ? ACCOUNT + url : url;
}

/** Whether a URL is HTTPS on account.xiaomi.com. */
export function onAccountHost(url: string): boolean {
    return url.startsWith(`${ACCOUNT}/`) || url === ACCOUNT;
}
