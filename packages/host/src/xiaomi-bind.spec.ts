// The phone binding, hardware- and network-free: the two flow steps, the
// identity check before a bind, and the one-hop redirect it walks.
//
// The cases are the ones of BindPhoneFlowTests, IdentityTokenTests,
// IdentityCodeTests, BindIdentityFlowTests and StepTests in
// tools/phone-bench/test_xiaomi.py.

import { describe, expect, it } from '@gjsify/unit';
import { existsSync, readFileSync, statSync } from 'node:fs';

import { ACCOUNT, aesCbcDecrypt, aesCbcEncrypt, base64Decode, base64Encode, utf8 } from '@phone-bench/core';

import {
    PassportApi,
    PassportError,
    PassportIdentity,
    SAFE,
    Verification,
    bindPendingPath,
    bindPhoneSend,
    bindPhoneVerify,
    loadBindPending,
    saveBindPending,
    saveSession,
} from './xiaomi/index.js';
import { FakeHttp, SSECURITY, start, withConfigDir } from './xiaomi.spec.js';

const PHONE = '+491701234567';
const IDENTITY = `${ACCOUNT}/identity`;
const IDENTITY_URL = `${IDENTITY}/authStart?sid=passportapi&context=CTX&_locale=en_US`;
const CHAIN = [
    `${IDENTITY}/result/check?x=1`,
    `${ACCOUNT}/auth/jump?userId=42&target=T`,
    `${SAFE}/user/modifySafePhone?phone=P&ticket=T`,
];
const CODE2 = { code: 2, description: 'identity', url: '/identity/authStart?sid=passportapi&context=C' };

/** The server's side of the account API: base64(AES(json)). */
function passportAnswer(answer: Record<string, unknown>): string {
    return base64Encode(aesCbcEncrypt(utf8(JSON.stringify(answer)), base64Decode(SSECURITY)));
}

/** One decrypted value of a posted form. */
function sent(form: Record<string, string> | undefined, name: string): string {
    return new TextDecoder().decode(
        aesCbcDecrypt(base64Decode(form?.[name] as string), base64Decode(SSECURITY)),
    );
}

interface Script {
    /** Answers of the account API, taken in order. */
    replies: Record<string, unknown>[];
    /** The hop of CHAIN that sets the serviceToken. */
    tokenAt?: number;
    routes?: Record<string, string | ((http: FakeHttp) => string)>;
}

/** The service login, the identity pages and the account API behind one client. */
class BindHttp extends FakeHttp {
    constructor(
        readonly script: Script,
        log: FakeHttp['log'],
    ) {
        const verify = (key: string, masked: string) => (http: FakeHttp) =>
            JSON.stringify(
                http.log[http.log.length - 1]?.method === 'POST'
                    ? { code: 0, location: CHAIN[0] }
                    : { code: 0, [key]: masked },
            );
        super(
            {
                [`${ACCOUNT}/pass/serviceLogin`]: start({
                    nonce: 'n',
                    ssecurity: SSECURITY,
                    location: `${ACCOUNT}/cb?a=1`,
                }),
                [`${ACCOUNT}/cb`]: (http: FakeHttp) => {
                    http.jar.serviceToken = 'st';
                    http.jar.cUserId = 'cu';
                    return '';
                },
                [`${IDENTITY}/authStart`]: '',
                [`${IDENTITY}/list`]: start({ code: 0, options: [4, 8] }),
                [`${IDENTITY}/auth/verifyPhone`]: verify('maskedPhone', '+49*****12'),
                [`${IDENTITY}/auth/verifyEmail`]: verify('maskedEmail', 'p***@x.org'),
                [`${IDENTITY}/auth/sendPhoneTicket`]: JSON.stringify({ code: 0 }),
                [`${IDENTITY}/auth/sendEmailTicket`]: JSON.stringify({ code: 0 }),
                ...script.routes,
            },
            {},
            log,
        );
    }

    override async request(
        method: string,
        url: string,
        options: Parameters<FakeHttp['request']>[2] = {},
    ): Promise<string> {
        if (!url.startsWith(SAFE)) return super.request(method, url, options);
        this.log.push({
            method,
            url,
            form: options.form,
            cookies: options.cookies,
            headers: options.headers,
        });
        const reply = this.script.replies.shift();
        if (reply === undefined) throw new Error(`no scripted answer for ${url}`);
        return passportAnswer(reply);
    }

    override async fetch(method: string, url: string): Promise<Uint8Array> {
        this.jar.ick = 'ick-1';
        return super.fetch(method, url);
    }

    override async step(url: string): Promise<string | undefined> {
        this.log.push({ method: 'STEP', url });
        const index = CHAIN.indexOf(url);
        if (index === (this.script.tokenAt ?? 1)) this.jar.serviceToken = 'AUTHST';
        return CHAIN[index + 1];
    }
}

/** A factory of fresh clients that share one script and one log. */
function factory(log: FakeHttp['log'], script: Script): () => BindHttp {
    return () => new BindHttp(script, log);
}

/** Runs `fn` with a private config directory that holds a saved session. */
async function withSession(fn: (log: FakeHttp['log']) => Promise<void>): Promise<void> {
    await withConfigDir(async () => {
        saveSession({ userId: '42', passToken: 'pt', deviceId: 'dev1' });
        await fn([]);
    });
}

/** The error `fn` throws, or `undefined`. */
async function thrown(fn: () => Promise<unknown>): Promise<Error | undefined> {
    try {
        await fn();
        return undefined;
    } catch (error) {
        return error as Error;
    }
}

const mode = (path: string): number => statSync(path).mode & 0o777;
const apiCalls = (log: FakeHttp['log']) => log.filter((entry) => entry.url.startsWith(SAFE));
const stepped = (log: FakeHttp['log']) =>
    log.filter((entry) => entry.method === 'STEP').map((entry) => entry.url);

export default async () => {
    await describe('the phone bind flows', async () => {
        await it('asks for the passportapi service and leaves a private pending file', async () => {
            await withSession(async (log) => {
                const record = await bindPhoneSend(
                    PHONE,
                    undefined,
                    undefined,
                    factory(log, { replies: [{ code: 0 }] }),
                );
                expect(log[0]?.params?.sid).toBe('passportapi');
                expect(record.state).toBe('code_sent');
                expect(JSON.stringify(record).includes('1701234567')).toBe(false);
                expect(mode(bindPendingPath())).toBe(0o600);
            });
        });

        await it('saves the CAPTCHA picture 0600 and answers it in the second run', async () => {
            await withSession(async (log) => {
                const captcha = {
                    code: 87001,
                    description: 'need captcha',
                    type: 'captcha',
                    info: '/pass/getCode?icodeType=antispam',
                };
                const first = await bindPhoneSend(
                    PHONE,
                    undefined,
                    undefined,
                    factory(log, { replies: [captcha] }),
                );
                expect([first.state, first.code, first.captcha_type]).toStrictEqual([
                    'captcha',
                    87001,
                    'captcha',
                ]);
                const picture = first.captcha_image as string;
                expect(mode(picture)).toBe(0o600);
                expect(Array.from(readFileSync(picture))).toStrictEqual([0x89, ...utf8('PNGcaptcha')]);
                log.length = 0;
                const second = await bindPhoneSend(
                    PHONE,
                    'Xy7k',
                    undefined,
                    factory(log, { replies: [{ code: 0 }] }),
                );
                expect(second.state).toBe('code_sent');
                expect(apiCalls(log)[0]?.cookies?.ick).toBe('ick-1');
                expect(existsSync(bindPendingPath())).toBe(true);
            });
        });

        await it('reports a slider CAPTCHA without an image', async () => {
            await withSession(async (log) => {
                const record = await bindPhoneSend(
                    PHONE,
                    undefined,
                    undefined,
                    factory(log, { replies: [{ code: 20031, description: 'risk' }] }),
                );
                expect([record.state, record.captcha_type, record.captcha_image]).toStrictEqual([
                    'captcha',
                    'manMachine',
                    null,
                ]);
                expect((record.next as string).includes('--vtoken')).toBe(true);
            });
        });

        await it('answers a CAPTCHA only for the number that is pending', async () => {
            await withSession(async (log) => {
                const run = () => bindPhoneSend(PHONE, 'x', undefined, factory(log, { replies: [] }));
                expect((await thrown(run))?.message.includes('no pending CAPTCHA')).toBe(true);
                saveBindPending({ phone: '+4999999999', ick: '', type: 'captcha' });
                expect((await thrown(run))?.message.includes('no pending CAPTCHA')).toBe(true);
                expect(log).toStrictEqual([]);
            });
        });

        await it('refuses a bad number before any request', async () => {
            await withSession(async (log) => {
                const error = await thrown(() =>
                    bindPhoneSend('01701234567', undefined, undefined, factory(log, { replies: [] })),
                );
                expect(error !== undefined).toBe(true);
                expect(log).toStrictEqual([]);
            });
        });

        await it('says clearly that there is no session', async () => {
            await withConfigDir(async () => {
                const error = await thrown(() =>
                    bindPhoneSend(PHONE, undefined, undefined, factory([], { replies: [] })),
                );
                expect(error?.message.includes('no saved Xiaomi session')).toBe(true);
            });
        });

        await it('takes the number from the pending file and clears it after the bind', async () => {
            await withSession(async (log) => {
                saveBindPending({ phone: PHONE, ick: '', type: '' });
                const record = await bindPhoneVerify(
                    '123456',
                    undefined,
                    false,
                    undefined,
                    undefined,
                    undefined,
                    factory(log, { replies: [{ code: 0 }] }),
                );
                expect(record.state).toBe('bound');
                expect(sent(apiCalls(log)[0]?.form, 'phone')).toBe(PHONE);
                expect(existsSync(bindPendingPath())).toBe(false);
            });
        });

        await it('refuses to bind without a number', async () => {
            await withSession(async (log) => {
                const error = await thrown(() =>
                    bindPhoneVerify(
                        '123456',
                        undefined,
                        false,
                        undefined,
                        undefined,
                        undefined,
                        factory(log, { replies: [] }),
                    ),
                );
                expect(error?.message.includes('no phone number')).toBe(true);
            });
        });

        await it('keeps the pending file after a wrong code, for a retry', async () => {
            await withSession(async (log) => {
                saveBindPending({ phone: PHONE, ick: '', type: '' });
                const error = await thrown(() =>
                    bindPhoneVerify(
                        '123456',
                        undefined,
                        false,
                        undefined,
                        undefined,
                        undefined,
                        factory(log, { replies: [{ code: 70014, description: 'wrong' }] }),
                    ),
                );
                expect(error?.message.includes('70014')).toBe(true);
                expect(error?.message.includes('--send-code')).toBe(true);
                expect(loadBindPending()?.phone).toBe(PHONE);
            });
        });

        await it('keeps only the number of an expired pending file', async () => {
            await withSession(async () => {
                saveBindPending({ phone: PHONE, ick: 'x', ticket: '123456', type: '' });
                const state = loadBindPending(bindPendingPath(), () => Date.now() / 1000 + 605);
                expect(state?.phone).toBe(PHONE);
                expect(state?.ticket).toBe(undefined);
                expect(loadBindPending()?.ticket).toBe(undefined);
            });
        });

        await it('keeps the number after another error', async () => {
            await withSession(async (log) => {
                const error = await thrown(() =>
                    bindPhoneVerify(
                        '123456',
                        PHONE,
                        false,
                        undefined,
                        undefined,
                        undefined,
                        factory(log, { replies: [{ code: 99, description: 'x' }] }),
                    ),
                );
                expect(error instanceof PassportError).toBe(true);
                expect(loadBindPending()?.phone).toBe(PHONE);
            });
        });

        await it('does not take another refusal for a wrong code', async () => {
            await withSession(async (log) => {
                const error = await thrown(() =>
                    bindPhoneVerify(
                        '123456',
                        PHONE,
                        false,
                        undefined,
                        undefined,
                        undefined,
                        factory(log, { replies: [{ code: 99, description: 'ref 170014' }] }),
                    ),
                );
                expect((error as PassportError).code).toBe(99);
            });
        });
    });

    await describe('the identity check token', async () => {
        const verification = (log: FakeHttp['log'], script: Partial<Script> = {}): Verification =>
            new Verification(new BindHttp({ replies: [], ...script }, log), IDENTITY_URL, 'email');

        await it('uses the sid of the identity page', async () => {
            const log: FakeHttp['log'] = [];
            await verification(log).options();
            const listed = log.filter((entry) => entry.url.endsWith('/identity/list'));
            expect(listed.map((entry) => entry.params?.sid)).toStrictEqual(['passportapi']);
        });

        await it('is the serviceToken of the redirect chain, and the API is never requested', async () => {
            const log: FakeHttp['log'] = [];
            expect(await verification(log).identityToken('123456')).toBe('AUTHST');
            expect(stepped(log)).toStrictEqual(CHAIN.slice(0, 2));
        });

        await it('stops before the API host when the chain sets no token', async () => {
            const log: FakeHttp['log'] = [];
            const error = await thrown(() => verification(log, { tokenAt: 99 }).identityToken('123456'));
            expect(error?.message.includes('authST')).toBe(true);
            expect(stepped(log)).toStrictEqual(CHAIN.slice(0, 2));
        });

        await it('raises on a wrong code before any hop', async () => {
            const log: FakeHttp['log'] = [];
            const routes = { [`${IDENTITY}/auth/verifyEmail`]: JSON.stringify({ code: 70014 }) };
            const error = await thrown(() => verification(log, { routes }).identityToken('123456'));
            expect(error !== undefined).toBe(true);
            expect(stepped(log)).toStrictEqual([]);
        });
    });

    await describe('server code 2', async () => {
        const service = {
            ssecurity: SSECURITY,
            cookies: { serviceToken: 'st' },
            deviceId: 'dev1',
            userId: '42',
            cUserId: 'cu',
        };
        const bind = (reply: Record<string, unknown>) =>
            thrown(() =>
                new PassportApi(service, factory([], { replies: [reply] })).bindPhone(PHONE, '123456'),
            );

        await it('is an identity request with url or notificationUrl', async () => {
            for (const key of ['url', 'notificationUrl']) {
                const error = await bind({
                    code: 2,
                    description: 'need auth',
                    [key]: '/identity/authStart?sid=passportapi',
                });
                expect(error instanceof PassportIdentity).toBe(true);
                expect((error as PassportIdentity).url).toBe(`${IDENTITY}/authStart?sid=passportapi`);
            }
        });

        await it('is a plain refusal when it points elsewhere', async () => {
            const error = await bind({ code: 2, description: 'x', url: 'https://evil.example/authStart' });
            expect(error instanceof PassportError).toBe(true);
            expect(error instanceof PassportIdentity).toBe(false);
        });
    });

    await describe('the identity check before a bind', async () => {
        const first = (log: FakeHttp['log']) =>
            bindPhoneVerify(
                '123456',
                PHONE,
                false,
                undefined,
                undefined,
                undefined,
                factory(log, { replies: [CODE2] }),
            );
        const second = (log: FakeHttp['log'], replies: Record<string, unknown>[]) =>
            bindPhoneVerify(
                undefined,
                undefined,
                false,
                '654321',
                undefined,
                undefined,
                factory(log, { replies }),
            );

        await it('sends the e-mail code and parks everything 0600', async () => {
            await withSession(async (log) => {
                const record = await first(log);
                expect([record.state, record.channel]).toStrictEqual(['identity_code_sent', 'email']);
                expect(log.filter((entry) => entry.url.includes('sendEmailTicket')).length).toBe(1);
                expect(log.some((entry) => entry.url.includes('sendPhoneTicket'))).toBe(false);
                expect(mode(bindPendingPath())).toBe(0o600);
                const pending = loadBindPending();
                expect([pending?.ticket, pending?.phone]).toStrictEqual(['123456', PHONE]);
                expect(JSON.stringify(record).includes('123456')).toBe(false);
                expect(JSON.stringify(record).includes('pt')).toBe(false);
            });
        });

        await it('completes the check in the second run and binds with authST', async () => {
            await withSession(async (log) => {
                await first(log);
                log.length = 0;
                const record = await second(log, [{ code: 0 }]);
                expect(record.state).toBe('bound');
                const form = apiCalls(log)[0]?.form;
                expect([sent(form, 'authST'), sent(form, 'ticket')]).toStrictEqual(['AUTHST', '123456']);
                expect(existsSync(bindPendingPath())).toBe(false);
            });
        });

        await it('refuses an e-mail code without a pending check, before the account API', async () => {
            await withSession(async (log) => {
                const error = await thrown(() =>
                    bindPhoneVerify(
                        '123456',
                        PHONE,
                        false,
                        '654321',
                        undefined,
                        undefined,
                        factory(log, { replies: [] }),
                    ),
                );
                expect(error?.message.includes('no identity check is pending')).toBe(true);
                expect(apiCalls(log)).toStrictEqual([]);
            });
        });

        await it('fails on a second code 2 instead of looping', async () => {
            await withSession(async (log) => {
                await first(log);
                const error = await thrown(() => second(log, [CODE2]));
                expect(error?.message.includes('again')).toBe(true);
            });
        });
    });
};
