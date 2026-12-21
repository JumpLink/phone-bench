// AES-CBC with PKCS#7 padding (FIPS-197 / NIST SP 800-38A).
//
// WHY OWN CODE. The session key `ssecurity` decrypts every Xiaomi answer.
// Handing it to `openssl -K` would put it in the process list, and GJS has
// no `crypto` at all (checked: undefined in GJS 1.90). A small block
// cipher in the same process is the safer trade, and the tests check it
// against the FIPS-197 and NIST vectors.
//
// This is a port of the Python prototype's `xiaomi_account.py`; the shapes
// are kept so a reader can compare the two side by side.

import { XiaomiError } from './errors.js';

const SBOX = new Uint8Array(256);
const INV_SBOX = new Uint8Array(256);
{
    let p = 1;
    let q = 1;
    for (;;) {
        p = p ^ ((p << 1) & 0xff) ^ (p & 0x80 ? 0x1b : 0);
        q ^= (q << 1) & 0xff;
        q ^= (q << 2) & 0xff;
        q ^= (q << 4) & 0xff;
        if (q & 0x80) q ^= 0x09;
        let x = q;
        for (const shift of [1, 2, 3, 4]) x ^= ((q << shift) | (q >> (8 - shift))) & 0xff;
        SBOX[p] = (x ^ 0x63) & 0xff;
        if (p === 1) break;
    }
    SBOX[0] = 0x63;
    for (let i = 0; i < 256; i += 1) INV_SBOX[SBOX[i] as number] = i;
}

function xtime(a: number): number {
    return a & 0x80 ? ((a << 1) ^ 0x1b) & 0xff : a << 1;
}

function mul(a: number, b: number): number {
    let out = 0;
    let left = a;
    let right = b;
    while (right) {
        if (right & 1) out ^= left;
        left = xtime(left);
        right >>= 1;
    }
    return out;
}

function expandKey(key: Uint8Array): number[][] {
    if (key.length !== 16 && key.length !== 24 && key.length !== 32) {
        throw new XiaomiError(`AES key of ${key.length} bytes`);
    }
    const nk = key.length / 4;
    const rounds = nk + 6;
    const words: number[][] = [];
    for (let i = 0; i < nk; i += 1) words.push(Array.from(key.slice(4 * i, 4 * i + 4)));
    let rcon = 1;
    for (let i = nk; i < 4 * (rounds + 1); i += 1) {
        let word = [...(words[i - 1] as number[])];
        if (i % nk === 0) {
            word = [...word.slice(1), word[0] as number].map((b) => SBOX[b] as number);
            word[0] = (word[0] as number) ^ rcon;
            rcon = xtime(rcon);
        } else if (nk > 6 && i % nk === 4) {
            word = word.map((b) => SBOX[b] as number);
        }
        words.push(word.map((value, index) => value ^ (words[i - nk] as number[])[index]!));
    }
    const roundKeys: number[][] = [];
    for (let r = 0; r <= rounds; r += 1) {
        roundKeys.push(words.slice(4 * r, 4 * r + 4).flat());
    }
    return roundKeys;
}

function add(state: number[], roundKey: number[]): number[] {
    return state.map((value, index) => value ^ (roundKey[index] as number));
}

function mix(state: number[], factors: readonly [number, number, number, number]): number[] {
    const out: number[] = [];
    for (let c = 0; c < 4; c += 1) {
        const col = state.slice(4 * c, 4 * c + 4);
        for (let r = 0; r < 4; r += 1) {
            let value = 0;
            for (let i = 0; i < 4; i += 1) {
                value ^= mul(col[i] as number, factors[(i - r + 4) % 4] as number);
            }
            out.push(value);
        }
    }
    return out;
}

function encryptBlock(block: Uint8Array, keys: number[][]): Uint8Array {
    let state = add(Array.from(block), keys[0] as number[]);
    for (let r = 1; r < keys.length; r += 1) {
        state = state.map((b) => SBOX[b] as number);
        state = Array.from({ length: 16 }, (_, index) => {
            const c = Math.floor(index / 4);
            const row = index % 4;
            return state[4 * ((c + row) % 4) + row] as number;
        });
        if (r !== keys.length - 1) state = mix(state, [2, 3, 1, 1]);
        state = add(state, keys[r] as number[]);
    }
    return Uint8Array.from(state);
}

function decryptBlock(block: Uint8Array, keys: number[][]): Uint8Array {
    let state = add(Array.from(block), keys[keys.length - 1] as number[]);
    for (let r = keys.length - 2; r >= 0; r -= 1) {
        const shifted = Array.from({ length: 16 }, () => 0);
        for (let c = 0; c < 4; c += 1) {
            for (let row = 0; row < 4; row += 1) {
                shifted[4 * ((c + row) % 4) + row] = state[4 * c + row] as number;
            }
        }
        state = shifted.map((b) => INV_SBOX[b] as number);
        state = add(state, keys[r] as number[]);
        if (r !== 0) state = mix(state, [14, 11, 13, 9]);
    }
    return Uint8Array.from(state);
}

function pad(data: Uint8Array): Uint8Array {
    const n = 16 - (data.length % 16);
    const out = new Uint8Array(data.length + n);
    out.set(data);
    out.fill(n, data.length);
    return out;
}

function unpad(data: Uint8Array): Uint8Array {
    const n = data.length > 0 ? (data[data.length - 1] as number) : 0;
    const tail = data.slice(data.length - n);
    const valid =
        data.length > 0 && data.length % 16 === 0 && n >= 1 && n <= 16 && tail.every((byte) => byte === n);
    if (!valid) {
        throw new XiaomiError("the server's answer did not decrypt (wrong session key?)");
    }
    return data.slice(0, data.length - n);
}

/**
 * The IV the Xiaomi servers use: the ASCII digits `0102030405060708`.
 *
 * It is a fixed string, not a counter of the bytes 1 to 16: the Python
 * prototype has `IV = b"0102030405060708"`, and the fixed-value vector
 * only matches with exactly those bytes.
 */
export const XIAOMI_IV = new TextEncoder().encode('0102030405060708');

/** Encrypts with AES-CBC; the plaintext is padded unless `pad` is false. */
export function aesCbcEncrypt(
    plain: Uint8Array,
    key: Uint8Array,
    iv: Uint8Array = XIAOMI_IV,
    padText = true,
): Uint8Array {
    const keys = expandKey(key);
    const data = padText ? pad(plain) : plain;
    if (data.length % 16 !== 0) {
        throw new XiaomiError('the plaintext is not block aligned');
    }
    let previous = iv;
    const out = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i += 16) {
        const block = data.slice(i, i + 16);
        const xored = block.map((value, index) => value ^ (previous[index] as number));
        previous = encryptBlock(xored, keys);
        out.set(previous, i);
    }
    return out;
}

/** Decrypts AES-CBC; the padding is checked and removed unless `pad` is false. */
export function aesCbcDecrypt(
    cipher: Uint8Array,
    key: Uint8Array,
    iv: Uint8Array = XIAOMI_IV,
    unpadText = true,
): Uint8Array {
    if (cipher.length % 16 !== 0) {
        throw new XiaomiError("the server's answer is not block aligned");
    }
    const keys = expandKey(key);
    let previous = iv;
    const out = new Uint8Array(cipher.length);
    for (let i = 0; i < cipher.length; i += 16) {
        const block = cipher.slice(i, i + 16);
        const decrypted = decryptBlock(block, keys);
        out.set(
            decrypted.map((value, index) => value ^ (previous[index] as number)),
            i,
        );
        previous = block;
    }
    return unpadText ? unpad(out) : out;
}
