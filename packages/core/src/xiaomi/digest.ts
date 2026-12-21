// MD5 and SHA-1 (with HMAC), the two hashes the Xiaomi wire format uses.
//
// WHY OWN CODE. GJS has no `crypto` (checked: undefined in GJS 1.90) and
// no `node:crypto` in this package, and the protocol code must run in a
// browser too. Both hashes are short and fully specified, and the tests
// check them against published vectors.
//
// MD5 is only here because the account server takes the password as an
// upper-case MD5 hex. It is not a security decision of ours: the hash
// goes over HTTPS to account.xiaomi.com and nowhere else.

/** Turns bytes into their lower-case hex form. */
export function hex(data: Uint8Array): string {
    let out = '';
    for (const byte of data) out += byte.toString(16).padStart(2, '0');
    return out;
}

/** Concatenates byte arrays. */
export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
    const length = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}

/** Encodes text as UTF-8 bytes. */
export function utf8(text: string): Uint8Array {
    return new TextEncoder().encode(text);
}

/** Decodes UTF-8 bytes. */
export function fromUtf8(data: Uint8Array): string {
    return new TextDecoder('utf-8').decode(data);
}

const MD5_SHIFTS = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5,
    9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6,
    10, 15, 21, 6, 10, 15, 21,
];

const MD5_CONSTANTS: number[] = Array.from(
    { length: 64 },
    (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0,
);

/** The MD5 of bytes (RFC 1321). */
export function md5(data: Uint8Array): Uint8Array {
    const length = data.length;
    const padded = new Uint8Array((((length + 8) >> 6) + 1) << 6);
    padded.set(data);
    padded[length] = 0x80;
    const view = new DataView(padded.buffer);
    // The length in bits, little-endian, in the last eight bytes.
    view.setUint32(padded.length - 8, (length * 8) >>> 0, true);
    view.setUint32(padded.length - 4, Math.floor((length * 8) / 0x100000000), true);

    let a0 = 0x67452301;
    let b0 = 0xefcdab89;
    let c0 = 0x98badcfe;
    let d0 = 0x10325476;
    for (let offset = 0; offset < padded.length; offset += 64) {
        const words: number[] = [];
        for (let i = 0; i < 16; i += 1) words.push(view.getUint32(offset + i * 4, true));
        let a = a0;
        let b = b0;
        let c = c0;
        let d = d0;
        for (let i = 0; i < 64; i += 1) {
            let f: number;
            let g: number;
            if (i < 16) {
                f = (b & c) | (~b & d);
                g = i;
            } else if (i < 32) {
                f = (d & b) | (~d & c);
                g = (5 * i + 1) % 16;
            } else if (i < 48) {
                f = b ^ c ^ d;
                g = (3 * i + 5) % 16;
            } else {
                f = c ^ (b | ~d);
                g = (7 * i) % 16;
            }
            const sum = (a + f + (MD5_CONSTANTS[i] as number) + (words[g] as number)) >>> 0;
            a = d;
            d = c;
            c = b;
            const shift = MD5_SHIFTS[i] as number;
            b = (b + ((sum << shift) | (sum >>> (32 - shift)))) >>> 0;
        }
        a0 = (a0 + a) >>> 0;
        b0 = (b0 + b) >>> 0;
        c0 = (c0 + c) >>> 0;
        d0 = (d0 + d) >>> 0;
    }
    const out = new Uint8Array(16);
    const outView = new DataView(out.buffer);
    outView.setUint32(0, a0, true);
    outView.setUint32(4, b0, true);
    outView.setUint32(8, c0, true);
    outView.setUint32(12, d0, true);
    return out;
}

/** The SHA-1 of bytes (FIPS 180-4). */
export function sha1(data: Uint8Array): Uint8Array {
    const length = data.length;
    const padded = new Uint8Array((((length + 8) >> 6) + 1) << 6);
    padded.set(data);
    padded[length] = 0x80;
    const view = new DataView(padded.buffer);
    // The length in bits, big-endian, in the last eight bytes.
    view.setUint32(padded.length - 8, Math.floor((length * 8) / 0x100000000));
    view.setUint32(padded.length - 4, (length * 8) >>> 0);

    let h0 = 0x67452301;
    let h1 = 0xefcdab89;
    let h2 = 0x98badcfe;
    let h3 = 0x10325476;
    let h4 = 0xc3d2e1f0;
    for (let offset = 0; offset < padded.length; offset += 64) {
        const words: number[] = [];
        for (let i = 0; i < 16; i += 1) words.push(view.getUint32(offset + i * 4));
        for (let i = 16; i < 80; i += 1) {
            const w =
                (words[i - 3] as number) ^
                (words[i - 8] as number) ^
                (words[i - 14] as number) ^
                (words[i - 16] as number);
            words.push((w << 1) | (w >>> 31));
        }
        let a = h0;
        let b = h1;
        let c = h2;
        let d = h3;
        let e = h4;
        for (let i = 0; i < 80; i += 1) {
            let f: number;
            let k: number;
            if (i < 20) {
                f = (b & c) | (~b & d);
                k = 0x5a827999;
            } else if (i < 40) {
                f = b ^ c ^ d;
                k = 0x6ed9eba1;
            } else if (i < 60) {
                f = (b & c) | (b & d) | (c & d);
                k = 0x8f1bbcdc;
            } else {
                f = b ^ c ^ d;
                k = 0xca62c1d6;
            }
            const temp = (((a << 5) | (a >>> 27)) + f + e + k + (words[i] as number)) >>> 0;
            e = d;
            d = c;
            c = (b << 30) | (b >>> 2);
            b = a;
            a = temp;
        }
        h0 = (h0 + a) >>> 0;
        h1 = (h1 + b) >>> 0;
        h2 = (h2 + c) >>> 0;
        h3 = (h3 + d) >>> 0;
        h4 = (h4 + e) >>> 0;
    }
    const out = new Uint8Array(20);
    const outView = new DataView(out.buffer);
    for (const [index, value] of [h0, h1, h2, h3, h4].entries()) {
        outView.setUint32(index * 4, value);
    }
    return out;
}

/** HMAC over SHA-1 (RFC 2104). */
export function hmacSha1(key: Uint8Array, message: Uint8Array): Uint8Array {
    const block = 64;
    const normalized = key.length > block ? sha1(key) : key;
    const padded = new Uint8Array(block);
    padded.set(normalized);
    const inner = new Uint8Array(block);
    const outer = new Uint8Array(block);
    for (let i = 0; i < block; i += 1) {
        inner[i] = (padded[i] as number) ^ 0x36;
        outer[i] = (padded[i] as number) ^ 0x5c;
    }
    return sha1(concatBytes(outer, sha1(concatBytes(inner, message))));
}
