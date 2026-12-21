// Base64, in both directions.
//
// WHY NOT `btoa`/`atob`. GJS does not have them (checked: both are
// undefined in GJS 1.90), and this package may not use a GLib helper: the
// protocol code runs in a browser as well as in GJS. The alphabet is the
// standard one with padding, which is what the Xiaomi servers send.

import { XiaomiError } from './errors.js';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** The value of each character, or -1. */
const VALUES: number[] = (() => {
    const table = Array.from({ length: 256 }, () => -1);
    for (let i = 0; i < ALPHABET.length; i += 1) table[ALPHABET.charCodeAt(i)] = i;
    return table;
})();

/** Encodes bytes as standard base64 with padding. */
export function base64Encode(data: Uint8Array): string {
    let out = '';
    for (let i = 0; i < data.length; i += 3) {
        const a = data[i] as number;
        const b = i + 1 < data.length ? (data[i + 1] as number) : 0;
        const c = i + 2 < data.length ? (data[i + 2] as number) : 0;
        out += ALPHABET[a >> 2];
        out += ALPHABET[((a & 0x03) << 4) | (b >> 4)];
        out += i + 1 < data.length ? ALPHABET[((b & 0x0f) << 2) | (c >> 6)] : '=';
        out += i + 2 < data.length ? ALPHABET[c & 0x3f] : '=';
    }
    return out;
}

/**
 * Decodes standard base64.
 *
 * Whitespace is ignored (the servers wrap long answers), a missing
 * padding is accepted, and anything else that is not base64 is an error
 * rather than silently dropped bytes: a truncated session key must fail
 * loudly.
 */
export function base64Decode(text: string): Uint8Array {
    const clean = text.replace(/\s+/g, '');
    const out: number[] = [];
    let buffer = 0;
    let bits = 0;
    for (const character of clean) {
        if (character === '=') break;
        const value = VALUES[character.charCodeAt(0)] ?? -1;
        if (value < 0) {
            throw new XiaomiError(`not base64: ${character}`);
        }
        buffer = (buffer << 6) | value;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out.push((buffer >> bits) & 0xff);
        }
    }
    return Uint8Array.from(out);
}
