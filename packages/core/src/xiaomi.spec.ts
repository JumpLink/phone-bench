// The hardware-free tests of the Xiaomi protocol code.
//
// The fixed values are the ones the Python prototype pinned (its
// `test_xiaomi.py`): the FIPS-197 and NIST vectors for the cipher, the
// MiUnlockTool 1.7.5 capture for the signed request, and the session key
// the tests share. They must pass unchanged: if one byte differs, the
// server refuses without saying why.

import { describe, expect, it } from '@gjsify/unit';

import { base64Decode, base64Encode } from './xiaomi/base64.js';
import { aesCbcDecrypt, aesCbcEncrypt } from './xiaomi/aes.js';
import { fromUtf8, hex, hmacSha1, md5, sha1, utf8 } from './xiaomi/digest.js';
import { CookieJar } from './xiaomi/cookies.js';
import { confirmationPhrase, interpret, maskPhone, phoneForServer } from './xiaomi/answers.js';
import {
    decodePassport,
    decodeResponse,
    pythonJson,
    signPassport,
    signRequest,
    startJson,
    zoneForRegion,
} from './xiaomi/wire.js';

/** The shared session key: the bytes 0 to 15, base64. */
const SSECURITY = base64Encode(Uint8Array.from({ length: 16 }, (_, i) => i));

function bytes(hexText: string): Uint8Array {
    return Uint8Array.from(hexText.match(/../g)?.map((pair) => Number.parseInt(pair, 16)) ?? []);
}

function reply(answer: Record<string, unknown>): string {
    // The server's answer is base64(AES(base64(JSON))) — the inner base64
    // is part of the format, not an encoding detail.
    const inner = utf8(base64Encode(utf8(JSON.stringify(answer))));
    return base64Encode(aesCbcEncrypt(inner, base64Decode(SSECURITY)));
}

export default async () => {
    await describe('base64', async () => {
        it('round-trips every length, with padding', () => {
            for (let length = 0; length < 8; length += 1) {
                const data = Uint8Array.from({ length }, (_, i) => i * 37 + 11);
                expect(base64Decode(base64Encode(data))).toStrictEqual(data);
            }
            expect(base64Encode(utf8('hello'))).toBe('aGVsbG8=');
            expect(fromUtf8(base64Decode('aGVsbG8='))).toBe('hello');
        });

        it('refuses what is not base64', () => {
            expect(() => base64Decode('!!!')).toThrow(/not base64/);
        });
    });

    await describe('the hashes', async () => {
        it('matches the published vectors', () => {
            expect(hex(md5(utf8('abc')))).toBe('900150983cd24fb0d6963f7d28e17f72');
            expect(hex(md5(utf8('')))).toBe('d41d8cd98f00b204e9800998ecf8427e');
            expect(hex(sha1(utf8('abc')))).toBe('a9993e364706816aba3e25717850c26c9cd0d89d');
            expect(hex(sha1(utf8('')))).toBe('da39a3ee5e6b4b0d3255bfef95601890afd80709');
        });

        it('HMAC-SHA1 matches RFC 2202', () => {
            // RFC 2202, test case 1.
            expect(
                hex(
                    hmacSha1(
                        Uint8Array.from({ length: 20 }, () => 0x0b),
                        utf8('Hi There'),
                    ),
                ),
            ).toBe('b617318655057264e28bc0b6fb378c8ef146be00');
            // Test case 2: a key shorter than the block.
            expect(hex(hmacSha1(utf8('Jefe'), utf8('what do ya want for nothing?')))).toBe(
                'effcdf6ae5eb2fa2d27416d5f184df9c259a7c79',
            );
        });
    });

    await describe('the AES-CBC cipher', async () => {
        it('matches FIPS-197 appendix C', () => {
            const plain = bytes('00112233445566778899aabbccddeeff');
            const zero = new Uint8Array(16);
            const cases: [number, string][] = [
                [16, '69c4e0d86a7b0430d8cdb78070b4c55a'],
                [24, 'dda97ca4864cdfe06eaf70a0ec0d7191'],
                [32, '8ea2b7ca516745bfeafc49904b496089'],
            ];
            for (const [length, expected] of cases) {
                const key = Uint8Array.from({ length }, (_, i) => i);
                const cipher = aesCbcEncrypt(plain, key, zero, false);
                expect(hex(cipher)).toBe(expected);
                expect(aesCbcDecrypt(cipher, key, zero, false)).toStrictEqual(plain);
            }
        });

        it('matches the NIST CBC vector and pads a full block', () => {
            const key = bytes('2b7e151628aed2a6abf7158809cf4f3c');
            const iv = bytes('000102030405060708090a0b0c0d0e0f');
            const plain = bytes('6bc1bee22e409f96e93d7e117393172a');
            const cipher = aesCbcEncrypt(plain, key, iv);
            expect(hex(cipher.slice(0, 16))).toBe('7649abac8119b246cee98e9b12e9197d');
            expect(cipher.length).toBe(32);
            expect(aesCbcDecrypt(cipher, key, iv)).toStrictEqual(plain);
        });

        it('refuses a bad padding', () => {
            const key = new Uint8Array(16);
            const cipher = aesCbcEncrypt(new Uint8Array(16).fill(0x78), key, new Uint8Array(16), false);
            expect(() => aesCbcDecrypt(cipher, key, new Uint8Array(16))).toThrow(/did not decrypt/);
        });
    });

    await describe('the signed unlock request', async () => {
        it('matches MiUnlockTool 1.7.5 byte for byte', () => {
            // Captured from MiUnlockTool's _send() with this key, path and
            // parameters, network mocked.
            const params = { appId: '1', data: { product: 'apollo', uid: '123' }, nonce: 'abc' };
            expect(signRequest('/api/v3/ahaUnlock', params, SSECURITY)).toStrictEqual({
                appId: 'Bo1RjiwVfbmJIFwcKuTTKA==',
                data: 'kfKPGTqo6B2UkpxZBOZm4Yt24eia0XmQnAoakhvVzDn4X3uEEoyHE4oABoVhT4i76LeaCZHFRQPVxWrf8qz2Pg==',
                nonce: 'IPoRLfAfYWs5vNBxZ2shkA==',
                sid: 'v5ZzLQgv3HuKcrQFkZlonQj1+sj/u5JLmPSHGuh5W/I=',
                sign: 'g99KfmjTYkw6L9xlmgQySwfXeM/+ABFHxrLmXpZzR2DxncGN05rnFwfRcZqKP+0g',
                signature: 'v6Z2AGfnFdA+/LKckV9KTyVJQ5A=',
            });
        });

        it('does not change the caller object', () => {
            const params = { appId: '1', data: { product: 'apollo' } };
            signRequest('/x', params, SSECURITY);
            expect(params).toStrictEqual({ appId: '1', data: { product: 'apollo' } });
        });

        it('round-trips an answer and refuses garbage', () => {
            expect(decodeResponse(reply({ code: 0, nonce: 'n' }), SSECURITY).nonce).toBe('n');
            for (const text of ['!!!', base64Encode(new Uint8Array(16).fill(0x78)), reply({ nocode: 1 })]) {
                expect(() => decodeResponse(text, SSECURITY)).toThrow(/could not be read|no result code/);
            }
        });
    });

    await describe("Python's JSON, for the signed data", async () => {
        it('writes the separators and the ASCII escapes json.dumps writes', () => {
            expect(pythonJson({ b: 1, a: [true, null, 'x'] })).toBe('{"b": 1, "a": [true, null, "x"]}');
            expect(pythonJson('ä')).toBe('"\\u00e4"');
            expect(pythonJson('line\n')).toBe('"line\\n"');
        });
    });

    await describe('the account API form', async () => {
        it('encrypts values, keeps underscore keys and signs the chain', () => {
            const form = signPassport(
                'https://api.account.xiaomi.com/pass/v2/safe/user/modifySafePhone',
                { userId: '42', _locale: 'en_US', empty: '' },
                SSECURITY,
            );
            expect(form._locale).toBe('en_US');
            expect('empty' in form).toBe(false);
            expect(form.userId).not.toBe('42');
            expect(typeof form.signature).toBe('string');
        });

        it('reads an encrypted answer and a plain error page alike', () => {
            const encrypted = base64Encode(
                aesCbcEncrypt(utf8(JSON.stringify({ code: 0, ok: true })), base64Decode(SSECURITY)),
            );
            expect(decodePassport(encrypted, SSECURITY).ok).toBe(true);
            expect(decodePassport('{"code": 401, "description": "no"}', SSECURITY).code).toBe(401);
            expect(() => decodePassport('not json', SSECURITY)).toThrow(/could not be read/);
        });
    });

    await describe('the cookie jar', async () => {
        it('keeps a cookie on its domain, path and scheme', () => {
            const jar = new CookieJar();
            jar.setCookie(
                'passToken=pt; Domain=.account.xiaomi.com; Path=/; Secure',
                'https://account.xiaomi.com/pass/serviceLogin',
            );
            expect(jar.asRecord()).toStrictEqual({ passToken: 'pt' });
            expect(jar.header('https://account.xiaomi.com/identity/list')).toContain('passToken=pt');
            expect(jar.header('http://account.xiaomi.com/identity/list')).toBe('');
            expect(jar.header('https://api.account.xiaomi.com/pass/v2/safe')).toContain('passToken=pt');
            expect(jar.header('https://unlock.update.miui.com/api')).toBe('');
        });

        it('drops an expired cookie and round-trips through the state', () => {
            const jar = new CookieJar();
            jar.setCookie('old=1; Max-Age=-1', 'https://account.xiaomi.com/');
            jar.setCookie('ick=abc', 'https://account.xiaomi.com/pass/getCode');
            expect(jar.asRecord()).toStrictEqual({ ick: 'abc' });
            const copy = new CookieJar();
            copy.import(jar.export());
            expect(copy.asRecord()).toStrictEqual({ ick: 'abc' });
        });
    });

    await describe('what an unlock answer means', async () => {
        it('reads the waiting hours from the data or from the text', () => {
            expect(interpret({ code: 20036, data: { waitHour: 108 } }).hours).toBe(108);
            expect(interpret({ code: 20036, descEN: 'unlock 71 hours later' }).hours).toBe(71);
            expect(interpret({ code: 20036 }).hours).toBe(null);
        });

        it('never carries the token of a ready answer', () => {
            const result = interpret({ code: 0, encryptData: 'aa', descEN: 'ok' });
            expect(result.state).toBe('ready');
            expect(JSON.stringify(result)).not.toContain('aa');
        });

        it('turns other codes into refusals with their text and hint', () => {
            const result = interpret({ code: 20031, description: 'not bound' });
            expect(result.state).toBe('refused');
            expect(result.description).toBe('not bound');
            expect(result.hint).toContain('not bound');
        });
    });

    await describe('the phone number', () => {
        it('is sent like the app sends it', () => {
            expect(phoneForServer('+49 170 1234567')).toBe('+491701234567');
            expect(phoneForServer('+8613800138000')).toBe('13800138000');
            expect(() => phoneForServer('0170 123')).toThrow();
        });
        it('is only ever shown masked', () => {
            expect(maskPhone('+491701234567')).toBe('+49…567');
            expect(maskPhone('+4912')).toBe('…');
        });
    });

    await describe('the account region', () => {
        it('maps to a zone, and unknown stays unknown', () => {
            expect(zoneForRegion('DE')).toBe('Europe');
            expect(zoneForRegion('de')).toBe('Europe');
            expect(zoneForRegion('CN')).toBe('China');
            expect(zoneForRegion('BR')).toBe('Singapore');
            expect(zoneForRegion(null)).toBe(undefined);
        });
    });

    await describe('the confirmation phrase', () => {
        it('names the product', () => {
            expect(confirmationPhrase('apollo')).toBe('ERASE apollo');
        });
    });

    await describe('the start prefix', () => {
        it('is required where the server always sends it', () => {
            expect(startJson('&&&START&&&{"code":0}').code).toBe(0);
            expect(() => startJson('{"code":0}')).toThrow(/unexpected answer/);
        });
    });
};
