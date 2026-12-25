// The hardware-free tests of the Xiaomi host layer.
//
// WHAT IS TESTED HERE. The session file modes, the HTTP conversation's
// cookie handling, the login chain, the signed APIs and the flows with
// their guards. The network is never reached: `Http` takes its transport
// as a parameter, the account functions take scripted clients, and the
// flows take a fake phone and a fake unlock API through DeviceContext.
//
// The cases are the ones of tools/phone-bench/test_xiaomi.py, kept in the
// same order where the subject is the same.

import { beforeEach, describe, expect, it } from '@gjsify/unit';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    ACCOUNT,
    START_PREFIX,
    aesCbcDecrypt,
    aesCbcEncrypt,
    base64Encode,
    utf8,
    zoneForRegion,
} from '@phone-bench/core';
import type { HttpResponse, HttpRequest } from './http.js';
import {
    CaptchaRequired,
    Http,
    PassportApi,
    PassportCaptcha,
    SecondStepRequired,
    UnlockApi,
    Verification,
    loadPending,
    openService,
    passwordLogin,
} from './xiaomi/index.js';
import type { HttpLike, ServiceSession, XiaomiSession, PassportError } from './xiaomi/index.js';
import { loadSession, saveSession, sessionPath } from './xiaomi/index.js';
import { loginSendCode, loginVerify, status as phoneStatus, unlock, unlockCheck } from './xiaomi/index.js';
import type { DeviceContext, UnlockApiLike } from './xiaomi/index.js';
import { locatePhone, restartIntoFastboot, unlockByCall } from './xiaomi/restart.js';
import { systemsContext } from './systems/seams.js';
import type { Fastboot } from './fastboot.js';
import { writePrivate } from './private-files.js';
import type { ProgramResult } from './program.js';

/** The shared session key: the bytes 0 to 15, base64. */
export const SSECURITY = base64Encode(Uint8Array.from({ length: 16 }, (_, i) => i));

/** The `&&&START&&&` prefix the account server puts in front of its JSON. */
export function start(answer: Record<string, unknown>): string {
    return START_PREFIX + JSON.stringify(answer);
}

/** A completed program. */
function completed(stdout = '', stderr = '', status = 0): ProgramResult {
    return { ok: status === 0, status, stdout, stderr };
}

/** Runs `fn` with XDG_CONFIG_HOME pointing at a fresh directory, then deletes it. */
export async function withConfigDir<T>(fn: () => Promise<T> | T): Promise<T> {
    const previous = GLib.getenv('XDG_CONFIG_HOME');
    const directory = mkdtempSync(join(tmpdir(), 'phone-bench-xiaomi-'));
    GLib.setenv('XDG_CONFIG_HOME', directory, true);
    try {
        return await fn();
    } finally {
        if (previous === null) GLib.unsetenv('XDG_CONFIG_HOME');
        else GLib.setenv('XDG_CONFIG_HOME', previous, true);
        rmSync(directory, { recursive: true, force: true });
    }
}

/** A scripted stand-in for the HTTP client: answers by URL prefix, records every request. */
export class FakeHttp implements HttpLike {
    routes: Record<string, string | ((http: FakeHttp) => string)>;
    jar: Record<string, string>;
    log: {
        method: string;
        url: string;
        params?: Record<string, string>;
        form?: Record<string, string>;
        cookies?: Record<string, string>;
        headers?: Record<string, string>;
    }[];
    fetched: string[] = [];

    constructor(
        routes: Record<string, string | ((http: FakeHttp) => string)>,
        jar: Record<string, string> = {},
        log: FakeHttp['log'] = [],
    ) {
        this.routes = routes;
        this.jar = jar;
        this.log = log;
    }

    async request(
        method: string,
        url: string,
        options: {
            params?: Record<string, string>;
            form?: Record<string, string>;
            cookies?: Record<string, string>;
            headers?: Record<string, string>;
        } = {},
    ): Promise<string> {
        this.log.push({
            method,
            url,
            params: options.params,
            form: options.form,
            cookies: options.cookies,
            headers: options.headers,
        });
        for (const [prefix, answer] of Object.entries(this.routes)) {
            if (url.startsWith(prefix)) return typeof answer === 'function' ? answer(this) : answer;
        }
        throw new Error(`unexpected request ${url}`);
    }

    async fetch(method: string, url: string): Promise<Uint8Array> {
        this.fetched.push(`${method} ${url}`);
        this.log.push({ method, url });
        return Uint8Array.from([0x89, ...utf8('PNGcaptcha')]);
    }

    async step(url: string): Promise<string | undefined> {
        this.log.push({ method: 'STEP', url });
        for (const [prefix, answer] of Object.entries(this.routes)) {
            if (url.startsWith(prefix)) {
                const text = typeof answer === 'function' ? answer(this) : answer;
                const next = JSON.parse(text) as { location?: string };
                return next.location;
            }
        }
        return undefined;
    }

    cookies(): Record<string, string> {
        return { ...this.jar };
    }

    exportCookies() {
        return Object.entries(this.jar).map(([name, value]) => ({
            name,
            value,
            domain: '',
            path: '/',
            secure: false,
            expires: null,
        }));
    }

    importCookies(cookies: readonly { name?: string; value?: string }[]): void {
        for (const cookie of cookies) {
            if (cookie.name !== undefined && cookie.value !== undefined) this.jar[cookie.name] = cookie.value;
        }
    }
}

/** The login routes: serviceLogin answers the start JSON, Auth2 the answer and the cookies. */
function loginFactory(authAnswer: string, log: FakeHttp['log'] = []): () => FakeHttp {
    return () =>
        new FakeHttp(
            {
                'https://account.xiaomi.com/pass/serviceLoginAuth2': (http: FakeHttp) => {
                    http.jar.deviceId = 'dev1';
                    http.jar.passToken = 'pt';
                    http.jar.userId = '42';
                    return authAnswer;
                },
                'https://account.xiaomi.com/pass/serviceLogin': start({
                    serviceParam: 'sp',
                    qs: 'q',
                    callback: 'cb',
                    _sign: 'sg',
                }),
            },
            {},
            log,
        );
}

/** A scripted unlock API server: every answer is base64(AES(base64(JSON))). */
class FakeApiHttp {
    answers: Record<string, () => Record<string, unknown>>;
    log: { method: string; url: string; params?: Record<string, string>; cookies?: Record<string, string> }[];

    constructor(answers: Record<string, () => Record<string, unknown>>, log: FakeApiHttp['log']) {
        this.answers = answers;
        this.log = log;
    }

    async request(
        method: string,
        url: string,
        options: { params?: Record<string, string>; cookies?: Record<string, string> } = {},
    ): Promise<string> {
        this.log.push({ method, url, params: options.params, cookies: options.cookies });
        const path = url.split('miui.com')[1] ?? '';
        const inner = utf8(base64Encode(utf8(JSON.stringify(this.answers[path]?.() ?? {}))));
        return base64Encode(aesCbcEncrypt(inner, base64Decode(SSECURITY)));
    }
}

function base64Decode(text: string): Uint8Array {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const out: number[] = [];
    let buffer = 0;
    let bits = 0;
    for (const character of text.replace(/=+$/, '')) {
        buffer = (buffer << 6) | alphabet.indexOf(character);
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out.push((buffer >> bits) & 0xff);
        }
    }
    return Uint8Array.from(out);
}

/** A fastboot with one apollo and one other device; records every call. */
function fakePhone(options: { unlocked?: string; fail?: readonly string[] } = {}): {
    fastboot: Fastboot;
    calls: string[][];
    writes(): string[][];
    stagedPath?: string;
    stagedBytes?: Uint8Array;
    state: { unlocked: string; token: string };
} {
    const calls: string[][] = [];
    const state = { unlocked: options.unlocked ?? 'no', token: '0x1AB:cd' };
    const fail = options.fail ?? [];
    const phone: ReturnType<typeof fakePhone> = {
        fastboot: (args) => {
            calls.push([...args]);
            if (args.length === 1 && args[0] === 'devices') {
                return completed('0badc0de\tfastboot\nOTHER123\tfastboot\n');
            }
            const serial = args[1];
            const rest = args.slice(2);
            if (rest[0] === 'getvar') {
                const name = rest[1] as string;
                if (name === 'product') {
                    return completed('', `product: ${serial === '0badc0de' ? 'apollo' : 'other'}\nFinished.`);
                }
                const values: Record<string, string> = {
                    unlocked: state.unlocked,
                    secure: 'yes',
                    token: state.token,
                };
                return completed('', `${name}: ${values[name]}\nFinished.`);
            }
            if (rest[0] === 'oem' && rest[1] === 'device-info') {
                return completed(
                    '',
                    '(bootloader) Device unlocked: false\n(bootloader) Device critical unlocked: false\nOKAY',
                );
            }
            if (rest[0] === 'stage') {
                phone.stagedPath = rest[1];
                phone.stagedBytes = Uint8Array.from(readFileSync(rest[1] as string));
            }
            if (fail.includes(rest[0] as string)) {
                return completed('', 'FAILED (remote: not allowed)', 1);
            }
            return completed('', 'OKAY');
        },
        calls,
        writes() {
            return calls.filter(
                (call) =>
                    call[2] === 'stage' ||
                    (call[2] === 'oem' && call[3] !== 'device-info') ||
                    ['flash', 'erase', 'reboot'].includes(call[2] as string),
            );
        },
        state,
    };
    return phone;
}

/** A fake unlock API, like the Python test's FakeApi. */
class FakeApi implements UnlockApiLike {
    static calls: unknown[][] = [];
    static answer: Record<string, unknown> = { code: 20036, descEN: 'Please unlock 55 hours later' };

    constructor(
        readonly zone: string,
        readonly service?: ServiceSession,
        readonly httpFactory?: unknown,
    ) {}

    async ahaUnlock(product: string, token: string): Promise<Record<string, unknown>> {
        FakeApi.calls.push(['aha', product, token]);
        return { ...FakeApi.answer };
    }

    async deviceClear(product: string): Promise<Record<string, unknown>> {
        FakeApi.calls.push(['clear', product]);
        return { code: 0, cleanOrNot: 1, notice: 'all data will be erased' };
    }
}

/** A context with a fake phone, a fake login and a fake API. */
/** Where the flow tests keep a token; never in the directory of the person. */
const tokenFile = join(mkdtempSync(join(tmpdir(), 'phone-bench-token-')), 'token.json');

function flowContext(
    phone: ReturnType<typeof fakePhone>,
    overrides: Partial<DeviceContext> = {},
): Partial<DeviceContext> {
    return {
        fastboot: phone.fastboot,
        obtainService: async () => ({
            session: { userId: '42', passToken: 'p', deviceId: 'd' },
            service: { ssecurity: SSECURITY, cookies: {}, deviceId: 'd', userId: '42', cUserId: '' },
        }),
        unlockApi: FakeApi,
        region: async () => 'DE',
        lease: () => ({ release: () => undefined }),
        unlockTokenPath: () => tokenFile,
        sleep: async () => undefined,
        ...overrides,
    };
}

export default async () => {
    await describe('the private files', async () => {
        await it('are 0600 in a 0700 directory and round-trip', async () => {
            await withConfigDir(async () => {
                const session = { userId: '42', passToken: 'pt', deviceId: 'dev1', extra: 'dropped' };
                saveSession(session as XiaomiSession);
                expect(statSync(sessionPath()).mode & 0o777).toBe(0o600);
                expect(statSync(join(sessionPath(), '..')).mode & 0o777).toBe(0o700);
                expect(loadSession()).toStrictEqual({ userId: '42', passToken: 'pt', deviceId: 'dev1' });
                expect(existsSync(`${sessionPath()}.tmp`)).toBe(false);
            });
        });

        await it('refuse a file that others can read', async () => {
            await withConfigDir(async () => {
                writePrivate(sessionPath(), '{"userId":"1","passToken":"p","deviceId":"d"}');
                // 0644: readable by the group and the world.
                chmodSync(sessionPath(), 0o644);
                let refused = false;
                try {
                    loadSession();
                } catch {
                    refused = true;
                }
                expect(refused).toBe(true);
            });
        });
    });

    await describe('the HTTP conversation', async () => {
        function scripted(answers: HttpResponse[]): { http: Http; requests: HttpRequest[] } {
            const requests: HttpRequest[] = [];
            const http = new Http(1000, async (request) => {
                requests.push(request);
                const answer = answers.shift();
                if (answer === undefined) throw new Error('unexpected request');
                return answer;
            });
            return { http, requests };
        }

        await it('follows a redirect by hand and keeps the cookie on its host', async () => {
            const { http, requests } = scripted([
                {
                    status: 302,
                    headers: {
                        location: 'https://account.xiaomi.com/next',
                        'set-cookie': 'passToken=SECRET; Path=/',
                    },
                    rawHeaders: [
                        ['Location', 'https://account.xiaomi.com/next'],
                        ['Set-Cookie', 'passToken=SECRET; Path=/'],
                    ],
                    body: new Uint8Array(0),
                },
                { status: 200, headers: {}, rawHeaders: [], body: utf8('ok') },
            ]);
            expect(await http.request('GET', 'https://account.xiaomi.com/pass/serviceLogin')).toBe('ok');
            expect(requests[1]?.url).toBe('https://account.xiaomi.com/next');
            expect(requests[1]?.headers?.Cookie).toBe('passToken=SECRET');
            expect(http.cookies()).toStrictEqual({ passToken: 'SECRET' });
        });

        await it('drops an explicit cookie when the redirect leaves its host', async () => {
            const { http, requests } = scripted([
                {
                    status: 302,
                    headers: { location: 'https://elsewhere.example/x' },
                    rawHeaders: [['Location', 'https://elsewhere.example/x']],
                    body: new Uint8Array(0),
                },
                { status: 200, headers: {}, rawHeaders: [], body: utf8('ok') },
            ]);
            await http.request('GET', 'https://account.xiaomi.com/pass/serviceLogin', {
                cookies: { passToken: 'SECRET' },
            });
            expect(requests[0]?.headers?.Cookie).toBe('passToken=SECRET');
            expect(requests[1]?.headers?.Cookie).toBe(undefined);
        });

        await it('does not echo the signed URL in an error', async () => {
            const { http } = scripted([
                { status: 403, headers: {}, rawHeaders: [], body: new Uint8Array(0) },
            ]);
            let message = '';
            try {
                await http.request('POST', 'https://eu-unlock.update.intl.miui.com/p', {
                    params: { sign: 'SECRET' },
                });
            } catch (error) {
                message = error instanceof Error ? error.message : String(error);
            }
            expect(message.includes('SECRET')).toBe(false);
            expect(message.includes('403')).toBe(true);
        });

        await it('turns a POST into a GET on a 302', async () => {
            const { http, requests } = scripted([
                {
                    status: 302,
                    headers: { location: 'https://account.xiaomi.com/end' },
                    rawHeaders: [['Location', 'https://account.xiaomi.com/end']],
                    body: new Uint8Array(0),
                },
                { status: 200, headers: {}, rawHeaders: [], body: utf8('ok') },
            ]);
            await http.request('POST', 'https://account.xiaomi.com/start', { form: { a: '1' } });
            expect(requests[0]?.method).toBe('POST');
            expect(requests[1]?.method).toBe('GET');
            expect(requests[1]?.body).toBe(undefined);
        });

        await it('steps one redirect without following it, and errors without the URL', async () => {
            const { http, requests } = scripted([
                {
                    status: 302,
                    headers: { location: '/auth/jump?x=1' },
                    rawHeaders: [],
                    body: new Uint8Array(0),
                },
                { status: 401, headers: {}, rawHeaders: [], body: new Uint8Array(0) },
            ]);
            expect(await http.step(`${ACCOUNT}/identity/result/check`)).toBe(`${ACCOUNT}/auth/jump?x=1`);
            expect(requests.length).toBe(1);
            let message = '';
            try {
                await http.step(`${ACCOUNT}/x?secret=1`);
            } catch (error) {
                message = error instanceof Error ? error.message : String(error);
            }
            expect(message.includes('401')).toBe(true);
            expect(message.includes('secret')).toBe(false);
        });

        // A scripted transport cannot see libsoup following a redirect on its own.
        await it('follows redirects itself over libsoup, seeing every hop', async () => {
            const seen: (string | null)[] = [];
            const other = new Soup.Server({});
            other.add_handler(null, (_server, message) => {
                seen.push(message.get_request_headers().get_one('Cookie'));
                message.set_status(200, null);
            });
            other.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY);
            const elsewhere = `http://localhost:${other.get_uris()[0]?.get_port()}/end`;
            const server = new Soup.Server({});
            server.add_handler(null, (_server, message) => {
                message.get_response_headers().append('Set-Cookie', 'hop=1; Path=/');
                message.get_response_headers().append('Location', elsewhere);
                message.set_status(302, null);
            });
            server.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY);
            const url = `http://127.0.0.1:${server.get_uris()[0]?.get_port()}/start`;
            try {
                const http = new Http(5000);
                await http.request('GET', url, { cookies: { passToken: 'SECRET' } });
                expect(http.cookies().hop).toBe('1');
                expect(seen).toStrictEqual([null]);
                expect(await new Http(5000).step(url)).toBe(elsewhere);
                expect(seen.length).toBe(1);
            } finally {
                server.disconnect();
                other.disconnect();
            }
        });
    });

    await describe('the login', async () => {
        await it('sends the password as upper-case MD5 and only to the account host', async () => {
            const log: FakeHttp['log'] = [];
            const session = await passwordLogin('me', 'secret', loginFactory(start({ code: 0 }), log));
            expect(session).toStrictEqual({ userId: '42', passToken: 'pt', deviceId: 'dev1' });
            const form = log[log.length - 1]?.form as Record<string, string>;
            expect(form.hash).toBe('5EBE2294ECD0E0F08EAB7690D2A6EE69');
            expect(form.user).toBe('me');
            expect(form.serviceParam).toBe('sp');
            expect(log.every((entry) => entry.url.startsWith('https://account.xiaomi.com'))).toBe(true);
            expect(JSON.stringify(log).includes('secret')).toBe(false);
        });

        await it('tells a wrong password, a CAPTCHA and a second step apart', async () => {
            const cases: [Record<string, unknown>, string][] = [
                [{ code: 70016 }, 'wrong account name or password'],
                [{ code: 87001 }, 'CAPTCHA'],
                [{ code: 0, notificationUrl: 'https://account.xiaomi.com/identity/x' }, 'second step'],
            ];
            for (const [answer, text] of cases) {
                let caught: unknown;
                try {
                    await passwordLogin('me', 'secret', loginFactory(start(answer)));
                } catch (error) {
                    caught = error;
                }
                const message = caught instanceof Error ? caught.message : '';
                expect(message.includes(text)).toBe(true);
                expect(message.includes('secret')).toBe(false);
            }
        });

        await it('refuses a login without cookies', async () => {
            const routes = {
                'https://account.xiaomi.com/pass/serviceLoginAuth2': start({ code: 0 }),
                'https://account.xiaomi.com/pass/serviceLogin': start({}),
            };
            let refused = false;
            try {
                await passwordLogin('me', 'x', () => new FakeHttp(routes));
            } catch {
                refused = true;
            }
            expect(refused).toBe(true);
        });

        await it('trades the passToken for service cookies', async () => {
            const log: FakeHttp['log'] = [];
            const routes = {
                'https://account.xiaomi.com/pass/serviceLogin': start({
                    nonce: 'n1',
                    ssecurity: SSECURITY,
                    location: 'https://s.example/cb?a=1',
                }),
                'https://s.example/cb': (http: FakeHttp) => {
                    http.jar.serviceToken = 'st';
                    http.jar.userId = '42';
                    return '';
                },
            };
            const session = { userId: '42', passToken: 'pt', deviceId: 'dev1' };
            const service = await openService(session, () => new FakeHttp(routes, {}, log));
            expect(service.ssecurity).toBe(SSECURITY);
            expect(service.cookies.serviceToken).toBe('st');
            expect(log[0]?.cookies).toStrictEqual(session);
            expect(log[1]?.url.includes('&clientSign=')).toBe(true);
        });

        await it('reports an expired session as such', async () => {
            const routes = { 'https://account.xiaomi.com/pass/serviceLogin': start({ code: 1 }) };
            let message = '';
            try {
                await openService({ userId: '1', passToken: 'p', deviceId: 'd' }, () => new FakeHttp(routes));
            } catch (error) {
                message = error instanceof Error ? error.message : '';
            }
            expect(message.includes('expired')).toBe(true);
        });

        await it('maps regions to zones', () => {
            expect(zoneForRegion('DE')).toBe('Europe');
            expect(zoneForRegion('de')).toBe('Europe');
            expect(zoneForRegion('CN')).toBe('China');
            expect(zoneForRegion('BR')).toBe('Singapore');
            expect(zoneForRegion(null)).toBe(undefined);
        });
    });

    await describe('the unlock API', async () => {
        await it('goes to the zone with the service cookies, values encrypted', async () => {
            const log: FakeApiHttp['log'] = [];
            const answers = {
                '/api/v2/nonce': () => ({ code: 0, nonce: 'N' }),
                '/api/v3/ahaUnlock': () => ({ code: 20036, descEN: 'Please unlock 55 hours later' }),
            };
            const service = {
                ssecurity: SSECURITY,
                cookies: { serviceToken: 'st' },
                deviceId: 'd',
                userId: '42',
                cUserId: '',
            };
            const api = new UnlockApi('Europe', service, (() => new FakeApiHttp(answers, log)) as never);
            const answer = await api.ahaUnlock('apollo', 'TOKEN');
            expect(answer.code).toBe(20036);
            expect(
                log.every((entry) => entry.url.startsWith('https://eu-unlock.update.intl.miui.com/')),
            ).toBe(true);
            expect(log.map((entry) => entry.url.split('/').pop())).toStrictEqual(['nonce', 'ahaUnlock']);
            expect(log[1]?.cookies).toStrictEqual({ serviceToken: 'st' });
            expect(JSON.stringify(log[1]?.params).includes('TOKEN')).toBe(false);
        });

        await it('refuses an unknown zone', () => {
            let refused = false;
            try {
                new UnlockApi('Mars', {} as ServiceSession);
            } catch {
                refused = true;
            }
            expect(refused).toBe(true);
        });
    });

    await describe('the unlock flows', async () => {
        beforeEach(async () => {
            rmSync(tokenFile, { force: true });
            FakeApi.answer = { code: 20036, descEN: 'Please unlock 55 hours later' };
        });

        const unlockFails = async (phone: ReturnType<typeof fakePhone>, options = {}): Promise<string> => {
            try {
                await unlock({ confirm: 'ERASE apollo', ...options }, flowContext(phone));
                return '';
            } catch (error) {
                return (error as Error).message;
            }
        };

        await it('keeps the token when the phone refuses it, and uses it again without the server', async () => {
            const fail = ['oem'];
            const phone = fakePhone({ fail });
            FakeApi.answer = { code: 0, encryptData: '00ff10' };
            const text = await unlockFails(phone);
            expect(text.includes('The token is saved') && !text.includes('00ff10')).toBe(true);
            expect(statSync(tokenFile).mode & 0o777).toBe(0o600);

            fail.length = 0;
            FakeApi.calls = [];
            FakeApi.answer = { code: 20030, descEN: 'only once a month' };
            const record = await unlock({ confirm: 'ERASE apollo' }, flowContext(phone));
            expect([record.unlocked, record.saved_token]).toStrictEqual([true, true]);
            expect(FakeApi.calls).toStrictEqual([]);
            expect(Array.from(phone.stagedBytes ?? [])).toStrictEqual([0x00, 0xff, 0x10]);

            // It goes only when the phone itself says so.
            expect(record.confirmed).toBe(false);
            expect(existsSync(tokenFile)).toBe(true);
            phone.state.unlocked = 'yes';
            phoneStatus(undefined, undefined, phone.fastboot, () => tokenFile);
            expect(existsSync(tokenFile)).toBe(false);
        });

        await it('starts the phone once it says itself that it is unlocked', async () => {
            const phone = fakePhone();
            FakeApi.answer = { code: 0, encryptData: '00ff10' };
            let seconds = 0;
            const sleep = async () => {
                if ((seconds += 1) === 3) phone.state.unlocked = 'yes';
            };
            const record = await unlock({ confirm: 'ERASE apollo' }, flowContext(phone, { sleep }));
            expect([record.unlocked, record.confirmed, seconds]).toStrictEqual([true, true, 3]);
            expect(phone.writes().at(-1)?.slice(2)).toStrictEqual(['reboot']);
            expect(existsSync(tokenFile)).toBe(false);
        });

        await it('says so when the phone restarts by itself after the unlock', async () => {
            const phone = fakePhone();
            FakeApi.answer = { code: 0, encryptData: '00ff10' };
            const fastboot: Fastboot = (args) =>
                args[0] === 'devices' && phone.writes().length === 2 ? completed() : phone.fastboot(args);
            const record = await unlock({ confirm: 'ERASE apollo' }, flowContext(phone, { fastboot }));
            expect([record.unlocked, record.confirmed]).toStrictEqual([true, false]);
            expect(String(record.next)).toContain('restarted by itself');
            expect([phone.writes().length, existsSync(tokenFile)]).toStrictEqual([2, true]);
        });

        await it('needs the text of its own plan when no person is at a terminal', async () => {
            const phone = fakePhone();
            FakeApi.calls = [];
            FakeApi.answer = { code: 0, encryptData: '00ff10' };
            const context = flowContext(phone, { sleep: async () => void (phone.state.unlocked = 'yes') });
            const plan = await unlockByCall({}, context);
            expect([plan.dry_run, plan.confirm]).toStrictEqual([true, 'ERASE apollo 0badc0de']);
            let text = '';
            try {
                await unlockByCall({ confirm: 'ERASE apollo' }, context);
            } catch (error) {
                text = (error as Error).message;
            }
            expect(text).toContain('not confirmed');
            expect([phone.writes().length, FakeApi.calls.length]).toStrictEqual([0, 0]);
            const record = await unlockByCall({ confirm: String(plan.confirm) }, context);
            expect([record.unlocked, record.confirmed]).toStrictEqual([true, true]);
        });

        await it('finds the phone in Android too, and brings it into fastboot', async () => {
            const phone = fakePhone();
            const log: string[] = [];
            let listed = '';
            let state = 'device';
            const fastboot: Fastboot = (args) =>
                args[0] === 'devices' ? completed(listed) : phone.fastboot(args);
            let time = 0;
            const context = systemsContext({
                run: async (argv) => {
                    if (argv[1] === 'devices') {
                        return completed(
                            `List of devices attached\n0badc0de ${state} usb:1-2 device:apollo\n`,
                        );
                    }
                    log.push(argv.join(' '));
                    return completed();
                },
                clock: {
                    now: () => time,
                    sleep: async (ms) => {
                        time += ms;
                        if (time >= 12_000 && log.length > 0) listed = '0badc0de\tfastboot\n';
                    },
                },
                lease: async (_id, _purpose, work) => work(),
                adbServerRunning: async () => true,
            });
            const found = await locatePhone('apollo', undefined, fastboot, context);
            expect(found).toStrictEqual({ serial: '0badc0de', product: 'apollo', link: 'adb' });
            await restartIntoFastboot(found, fastboot, context);
            expect(log).toStrictEqual(['adb -s 0badc0de reboot bootloader']);
            expect(time).toBe(12_000);
            expect((await locatePhone('apollo', undefined, fastboot, context)).link).toBe('fastboot');

            listed = '';
            for (const [product, now, words] of [
                ['apollo', 'unauthorized', 'allow USB debugging'],
                ['vili', 'device', 'no vili found'],
            ] as const) {
                state = now;
                let text = '';
                try {
                    await locatePhone(product, undefined, fastboot, context);
                } catch (error) {
                    text = (error as Error).message;
                }
                expect(text).toContain(words);
            }
        });

        await it('keeps an answer it cannot read', async () => {
            FakeApi.answer = { code: 0, encryptData: 'not hex' };
            expect(await unlockFails(fakePhone())).toContain('The token is saved');
            expect(readFileSync(tokenFile, 'utf-8')).toContain('not hex');
        });

        await it('does not use a token of an earlier start, and says so', async () => {
            const phone = fakePhone({ fail: ['oem'] });
            FakeApi.answer = { code: 0, encryptData: '00ff10' };
            await unlockFails(phone);
            const writes = phone.writes().length;
            phone.state.token = '0x2CD:ef';
            FakeApi.answer = { code: 20030, descEN: 'only once a month' };
            const record = await unlock({ confirm: 'ERASE apollo' }, flowContext(phone));
            expect(record.unlocked).toBe(false);
            expect(String(record.note)).toContain('was restarted since');
            expect([phone.writes().length, existsSync(tokenFile)]).toStrictEqual([writes, true]);
        });

        await it('asks the server for another token only on request', async () => {
            const phone = fakePhone({ fail: ['oem'] });
            FakeApi.answer = { code: 0, encryptData: '00ff10' };
            await unlockFails(phone);
            FakeApi.answer = { code: 0, encryptData: 'aa' };
            await unlockFails(phone);
            expect(Array.from(phone.stagedBytes ?? [])).toStrictEqual([0x00, 0xff, 0x10]);
            await unlockFails(phone, { newToken: true });
            expect(Array.from(phone.stagedBytes ?? [])).toStrictEqual([0xaa]);
        });

        await it('unlocks also when the token cannot be saved', async () => {
            FakeApi.answer = { code: 0, encryptData: '00ff10' };
            const unlockTokenPath = () => '/proc/nowhere/token.json';
            const context = flowContext(fakePhone(), { unlockTokenPath });
            expect((await unlock({ confirm: 'ERASE apollo' }, context)).unlocked).toBe(true);
        });

        await it('reads the status of the apollo and only reads', async () => {
            const phone = fakePhone();
            const record = phoneStatus(undefined, undefined, phone.fastboot);
            expect(record.serial).toBe('0badc0de');
            expect(record.product).toBe('apollo');
            expect(record.unlocked).toBe(false);
            expect(record.secure).toBe(true);
            expect(record.deviceInfo.join('\n').includes('Device unlocked: false')).toBe(true);
            expect(phone.writes()).toStrictEqual([]);
            expect(phone.calls.filter((call) => call.includes('OTHER123'))).toStrictEqual([
                ['-s', 'OTHER123', 'getvar', 'product'],
            ]);
        });

        await it('refuses a wrong product on an explicit serial', async () => {
            const phone = fakePhone();
            let refused = false;
            try {
                phoneStatus('OTHER123', undefined, phone.fastboot);
            } catch {
                refused = true;
            }
            expect(refused).toBe(true);
            expect(phone.calls[phone.calls.length - 1]?.slice(2)).toStrictEqual(['getvar', 'product']);
        });

        await it('reports the waiting hours and never writes', async () => {
            const phone = fakePhone();
            FakeApi.calls = [];
            const record = await unlockCheck({ acceptTokenBurn: true }, flowContext(phone));
            expect([record.state, record.hours, record.serial]).toStrictEqual(['waiting', 55, '0badc0de']);
            expect(phone.writes()).toStrictEqual([]);
            expect(FakeApi.calls).toStrictEqual([['aha', 'apollo', '0x1AB:cd']]);
        });

        await it('needs the token-burn acknowledgement before any network', async () => {
            const phone = fakePhone();
            FakeApi.calls = [];
            let refused = false;
            try {
                await unlockCheck({}, flowContext(phone));
            } catch {
                refused = true;
            }
            expect(refused).toBe(true);
            expect(FakeApi.calls).toStrictEqual([]);
        });

        await it('keeps the token when the wait is over and no one confirms', async () => {
            const phone = fakePhone();
            FakeApi.answer = { code: 0, encryptData: 'deadbeef' };
            const record = await unlockCheck({ acceptTokenBurn: true }, flowContext(phone));
            expect(record.state).toBe('ready');
            expect(JSON.stringify(record).includes('deadbeef')).toBe(false);
            expect(phone.writes()).toStrictEqual([]);
            expect(readFileSync(tokenFile, 'utf-8')).toContain('deadbeef');
        });

        await it('unlocks only with the exact phrase', async () => {
            const phone = fakePhone();
            FakeApi.answer = { code: 0, encryptData: '00ff10' };
            const asked: [string, string][] = [];
            for (const phrase of ['', 'yes', 'erase apollo']) {
                const record = await unlockCheck(
                    {
                        acceptTokenBurn: true,
                        confirm: (serial, product) => (asked.push([serial, product]), phrase),
                    },
                    flowContext(phone),
                );
                expect(record.unlocked).toBe(false);
                expect(phone.writes()).toStrictEqual([]);
            }
            expect(asked[0]).toStrictEqual(['0badc0de', 'apollo']);
            const record = await unlockCheck(
                { acceptTokenBurn: true, confirm: () => 'ERASE apollo' },
                flowContext(phone),
            );
            expect(record.unlocked).toBe(true);
            expect(phone.writes().map((call) => call.slice(2))).toStrictEqual([
                ['stage', phone.stagedPath],
                ['oem', 'unlock'],
            ]);
            expect(Array.from(phone.stagedBytes ?? [])).toStrictEqual([0x00, 0xff, 0x10]);
            expect(existsSync(join(phone.stagedPath as string, '..'))).toBe(false);
            expect(JSON.stringify(record).includes('00ff10')).toBe(false);
        });

        await it('never asks for the phrase while waiting', async () => {
            const phone = fakePhone();
            FakeApi.answer = { code: 20036, descEN: 'Please unlock 55 hours later' };
            const record = await unlockCheck(
                {
                    acceptTokenBurn: true,
                    confirm: () => {
                        throw new Error('asked');
                    },
                },
                flowContext(phone),
            );
            expect(record.state).toBe('waiting');
        });

        await it('stops on an unlocked phone before the login', async () => {
            const phone = fakePhone({ unlocked: 'yes' });
            FakeApi.calls = [];
            let refused = false;
            try {
                await unlockCheck({ acceptTokenBurn: true }, flowContext(phone));
            } catch {
                refused = true;
            }
            expect(refused).toBe(true);
            expect(FakeApi.calls).toStrictEqual([]);
        });

        await it('does nothing without the exact phrase', async () => {
            const phone = fakePhone();
            FakeApi.calls = [];
            for (const phrase of ['', 'yes', 'erase apollo', 'ERASE other']) {
                let refused = false;
                try {
                    await unlock({ confirm: phrase }, flowContext(phone));
                } catch {
                    refused = true;
                }
                expect(refused).toBe(true);
            }
            expect(FakeApi.calls).toStrictEqual([]);
            expect(phone.writes()).toStrictEqual([]);
        });

        await it('touches neither server nor phone in a dry run', async () => {
            const phone = fakePhone();
            FakeApi.calls = [];
            const record = await unlock({ dryRun: true }, flowContext(phone));
            expect(record.dry_run).toBe(true);
            expect(record.erases_user_data).toBe(true);
            expect(FakeApi.calls).toStrictEqual([]);
            expect(phone.writes()).toStrictEqual([]);
        });

        await it('stages nothing while the wait runs', async () => {
            const phone = fakePhone();
            FakeApi.answer = { code: 20036, descEN: 'Please unlock 55 hours later' };
            const record = await unlock({ confirm: 'ERASE apollo' }, flowContext(phone));
            expect(record.unlocked).toBe(false);
            expect(record.hours).toBe(55);
            expect(phone.writes()).toStrictEqual([]);
        });

        await it('stages the token, unlocks and removes the file', async () => {
            const phone = fakePhone();
            FakeApi.answer = { code: 0, encryptData: '00ff10' };
            const record = await unlock({ confirm: 'ERASE apollo' }, flowContext(phone));
            expect(record.unlocked).toBe(true);
            expect(phone.writes().map((call) => call.slice(2))).toStrictEqual([
                ['stage', phone.stagedPath],
                ['oem', 'unlock'],
            ]);
            expect(existsSync(phone.stagedPath as string)).toBe(false);
            expect(existsSync(join(phone.stagedPath as string, '..'))).toBe(false);
            expect(JSON.stringify(record).includes('00ff10')).toBe(false);
        });

        await it('is an error when oem unlock fails, and still cleans up', async () => {
            const phone = fakePhone({ fail: ['oem'] });
            FakeApi.answer = { code: 0, encryptData: '00ff10' };
            let failed = false;
            try {
                await unlock({ confirm: 'ERASE apollo' }, flowContext(phone));
            } catch {
                failed = true;
            }
            expect(failed).toBe(true);
            expect(existsSync(join(phone.stagedPath as string, '..'))).toBe(false);
        });

        await it('refuses to unlock an unlocked phone', async () => {
            const phone = fakePhone({ unlocked: 'yes' });
            FakeApi.calls = [];
            let refused = false;
            try {
                await unlock({ confirm: 'ERASE apollo' }, flowContext(phone));
            } catch {
                refused = true;
            }
            expect(refused).toBe(true);
            expect(FakeApi.calls).toStrictEqual([]);
        });
    });
    await describe('the second step', async () => {
        const NOTIFY = 'https://account.xiaomi.com/identity/authStart?context=CTX1&sid=unlockApi';
        const IDENTITY = `${ACCOUNT}/identity`;
        const CODE = '654321';

        function answerVerify(key: string, masked: string) {
            // GET shows the masked target, POST checks the code.
            return (http: FakeHttp) =>
                JSON.stringify(
                    http.log[http.log.length - 1]?.method === 'POST'
                        ? { code: 0, location: `${IDENTITY}/result/check?x=1` }
                        : { code: 0, [key]: masked },
                );
        }

        function identityRoutes(over: Record<string, string | ((http: FakeHttp) => string)> = {}) {
            return {
                [NOTIFY]: '',
                [`${IDENTITY}/list`]: start({ code: 0, options: [4, 8] }),
                [`${IDENTITY}/auth/verifyPhone`]: answerVerify('maskedPhone', '+49*****12'),
                [`${IDENTITY}/auth/verifyEmail`]: answerVerify('maskedEmail', 'p***@example.org'),
                [`${IDENTITY}/auth/sendPhoneTicket`]: JSON.stringify({ code: 0 }),
                [`${IDENTITY}/auth/sendEmailTicket`]: JSON.stringify({ code: 0 }),
                [`${IDENTITY}/result/check`]: (http: FakeHttp) => {
                    http.jar.passToken = 'pt2';
                    http.jar.userId = '42';
                    return '<html>ok</html>';
                },
                ...over,
            };
        }

        function verification(
            log: FakeHttp['log'] = [],
            over: Record<string, string | ((http: FakeHttp) => string)> = {},
        ): Verification {
            const http = new FakeHttp(
                identityRoutes(over),
                { deviceId: 'dev1', identity_session: 'is' },
                log,
            );
            return new Verification(http, NOTIFY);
        }

        await it('makes the login hand the verification over', async () => {
            const routes = {
                'https://account.xiaomi.com/pass/serviceLoginAuth2': start({
                    code: 0,
                    notificationUrl: NOTIFY,
                }),
                'https://account.xiaomi.com/pass/serviceLogin': start({}),
            };
            let caught: unknown;
            try {
                await passwordLogin('me', 'secret', () => new FakeHttp(routes));
            } catch (error) {
                caught = error;
            }
            expect(caught instanceof SecondStepRequired).toBe(true);
            expect((caught as SecondStepRequired).verification.context).toBe('CTX1');
            expect((caught as Error).message.includes('secret')).toBe(false);
        });

        await it('refuses a second step on a foreign host or scheme', () => {
            for (const url of [
                'https://evil.example/identity/authStart?context=x',
                'http://account.xiaomi.com/x',
            ]) {
                let refused = false;
                try {
                    new Verification(new FakeHttp({}), url);
                } catch {
                    refused = true;
                }
                expect(refused).toBe(true);
            }
        });

        await it('lists the channels with masked targets, on the account host only', async () => {
            const log: FakeHttp['log'] = [];
            const options = await verification(log).options();
            expect(options).toStrictEqual([
                { channel: 'sms', target: '+49*****12' },
                { channel: 'email', target: 'p***@example.org' },
            ]);
            expect(log.every((entry) => entry.url.startsWith(`${ACCOUNT}/`))).toBe(true);
            expect(log[1]?.params?.context).toBe('CTX1');
        });

        await it('refuses unknown options', async () => {
            let refused = false;
            try {
                await verification([], { [`${IDENTITY}/list`]: start({ code: 0, options: [16] }) }).options();
            } catch {
                refused = true;
            }
            expect(refused).toBe(true);
        });

        await it('posts the ick cookie with the code and handles a refusal', async () => {
            const log: FakeHttp['log'] = [];
            const v = verification(log);
            (v.http as FakeHttp).jar.ick = 'ICK';
            await v.sendCode('sms');
            expect(log[log.length - 1]?.form?.ick).toBe('ICK');
            expect(v.channel).toBe('sms');
            let message = '';
            try {
                await verification([], {
                    [`${IDENTITY}/auth/sendPhoneTicket`]: JSON.stringify({ code: 70022 }),
                }).sendCode('sms');
            } catch (error) {
                message = error instanceof Error ? error.message : '';
            }
            expect(message.includes('too many')).toBe(true);
        });

        await it('reports a CAPTCHA with its image and never answers it', async () => {
            const log: FakeHttp['log'] = [];
            const v = verification(log, {
                [`${IDENTITY}/auth/sendPhoneTicket`]: JSON.stringify({
                    code: 87001,
                    captchaUrl: '/pass/getCode?icodeType=x',
                }),
            });
            let caught: unknown;
            try {
                await v.sendCode('sms');
            } catch (error) {
                caught = error;
            }
            expect(caught instanceof CaptchaRequired).toBe(true);
            expect((caught as CaptchaRequired).url).toBe(`${ACCOUNT}/pass/getCode?icodeType=x`);
            expect(Array.from((caught as CaptchaRequired).image)).toStrictEqual([
                0x89,
                ...utf8('PNGcaptcha'),
            ]);
            expect(log[log.length - 2]?.form?.icode).toBe('');
        });

        await it('returns the session from a code and never echoes the code', async () => {
            const log: FakeHttp['log'] = [];
            const v = verification(log);
            await v.sendCode('sms');
            const session = await v.verify(` ${CODE}\n`);
            expect(session).toStrictEqual({ userId: '42', passToken: 'pt2', deviceId: 'dev1' });
            const post = log.find(
                (entry) => entry.url.endsWith('/auth/verifyPhone') && entry.method === 'POST',
            );
            expect([post?.form?.ticket, post?.form?._flag]).toStrictEqual([CODE, '4']);
            expect(log[log.length - 1]?.url.startsWith(`${IDENTITY}/result/check`)).toBe(true);

            const wrong = verification([], {
                [`${IDENTITY}/auth/verifyPhone`]: JSON.stringify({ code: 70014 }),
            });
            wrong.channel = 'sms';
            let message = '';
            try {
                await wrong.verify(CODE);
            } catch (error) {
                message = error instanceof Error ? error.message : '';
            }
            expect(message.includes(CODE)).toBe(false);
        });

        await it('sends a malformed code and a foreign location nowhere', async () => {
            const log: FakeHttp['log'] = [];
            const v = verification(log);
            v.channel = 'sms';
            let message = '';
            try {
                await v.verify('12; rm -rf');
            } catch (error) {
                message = error instanceof Error ? error.message : '';
            }
            expect(message.includes('rm -rf')).toBe(false);
            expect(log).toStrictEqual([]);

            const evil = verification([], {
                [`${IDENTITY}/auth/verifyPhone`]: JSON.stringify({
                    code: 0,
                    location: 'https://evil.example/x',
                }),
            });
            evil.channel = 'sms';
            let refused = false;
            try {
                await evil.verify(CODE);
            } catch {
                refused = true;
            }
            expect(refused).toBe(true);
        });

        await it('round-trips the real jar through the state', () => {
            const http = new Http();
            http.importCookies([
                {
                    name: 'identity_session',
                    value: 'is',
                    domain: 'account.xiaomi.com',
                    path: '/',
                    secure: true,
                    expires: null,
                },
            ]);
            const v = new Verification(http, NOTIFY, 'email', 5.0);
            const again = Verification.fromState(
                JSON.parse(JSON.stringify(v.toState())) as Record<string, unknown>,
            );
            expect(again.http.cookies()).toStrictEqual({ identity_session: 'is' });
            expect([again.channel, again.created, again.context]).toStrictEqual(['email', 5, 'CTX1']);
        });
    });

    await describe('the pending login', async () => {
        const NOTIFY = 'https://account.xiaomi.com/identity/authStart?context=CTX1&sid=unlockApi';
        const IDENTITY = `${ACCOUNT}/identity`;
        const CODE = '654321';

        async function withAccountEnv<T>(
            fn: (jar: Record<string, string>, log: FakeHttp['log']) => Promise<T>,
        ): Promise<T> {
            return withConfigDir(async () => {
                GLib.setenv('PHONE_BENCH_XIAOMI_USER', 'me', true);
                GLib.setenv('PHONE_BENCH_XIAOMI_PASSWORD', 'hunter2', true);
                const jar: Record<string, string> = {};
                const log: FakeHttp['log'] = [];
                try {
                    return await fn(jar, log);
                } finally {
                    GLib.unsetenv('PHONE_BENCH_XIAOMI_USER');
                    GLib.unsetenv('PHONE_BENCH_XIAOMI_PASSWORD');
                }
            });
        }

        function factory(jar: Record<string, string>, log: FakeHttp['log']): () => FakeHttp {
            const routes = {
                'https://account.xiaomi.com/pass/serviceLoginAuth2': start({
                    code: 0,
                    notificationUrl: NOTIFY,
                }),
                'https://account.xiaomi.com/pass/serviceLogin': start({}),
                [NOTIFY]: '',
                [`${IDENTITY}/list`]: start({ code: 0, options: [4, 8] }),
                [`${IDENTITY}/auth/verifyPhone`]: (http: FakeHttp) =>
                    JSON.stringify(
                        http.log[http.log.length - 1]?.method === 'POST'
                            ? { code: 0, location: `${IDENTITY}/result/check?x=1` }
                            : { code: 0, maskedPhone: '+49*****12' },
                    ),
                [`${IDENTITY}/auth/verifyEmail`]: JSON.stringify({
                    code: 0,
                    maskedEmail: 'p***@example.org',
                }),
                [`${IDENTITY}/auth/sendPhoneTicket`]: JSON.stringify({ code: 0 }),
                [`${IDENTITY}/auth/sendEmailTicket`]: JSON.stringify({ code: 0 }),
                [`${IDENTITY}/result/check`]: (http: FakeHttp) => {
                    http.jar.passToken = 'pt2';
                    http.jar.userId = '42';
                    return '<html>ok</html>';
                },
            };
            return () => {
                if (jar.deviceId === undefined) jar.deviceId = 'dev1';
                return new FakeHttp(routes, jar, log);
            };
        }

        await it('takes the first channel without asking when none is named', async () => {
            await withAccountEnv(async (jar, log) => {
                const sent = await loginSendCode(undefined, undefined, factory(jar, log));
                expect(sent.channel).toBe('sms');
            });
        });

        await it('saves a 0600 session over two steps and drops the pending login', async () => {
            await withAccountEnv(async (jar, log) => {
                const sent = await loginSendCode('sms', undefined, factory(jar, log));
                expect([sent.state, sent.channel, sent.target]).toStrictEqual([
                    'code_sent',
                    'sms',
                    '+49*****12',
                ]);
                const pending = join(sessionPath(), '..', 'xiaomi-pending.json');
                expect(statSync(pending).mode & 0o777).toBe(0o600);
                expect(
                    readFileSync(pending, 'utf-8').includes('hunter2') ||
                        JSON.stringify(sent).includes('hunter2'),
                ).toBe(false);
                const done = await loginVerify(CODE, factory(jar, log));
                expect(done.state).toBe('logged_in');
                expect(existsSync(pending)).toBe(false);
                expect(loadSession()?.passToken).toBe('pt2');
                expect(statSync(sessionPath()).mode & 0o777).toBe(0o600);
                expect(JSON.stringify(done).includes(CODE)).toBe(false);
            });
        });

        await it('refuses a missing or expired pending login', async () => {
            await withAccountEnv(async (jar, log) => {
                let refused = false;
                try {
                    await loginVerify(CODE, factory(jar, log));
                } catch {
                    refused = true;
                }
                expect(refused).toBe(true);
                const pending = join(sessionPath(), '..', 'xiaomi-pending.json');
                await loginSendCode(undefined, undefined, factory(jar, log));
                let message = '';
                try {
                    loadPending(factory(jar, log), undefined, () => 1e12);
                } catch (error) {
                    message = error instanceof Error ? error.message : '';
                }
                expect(message.includes('expired')).toBe(true);
                expect(existsSync(pending)).toBe(false);
            });
        });

        await it('waits for a person at a CAPTCHA and resumes the same login', async () => {
            await withAccountEnv(async (jar, log) => {
                let sends = 0;
                const base = factory(jar, log);
                const make = (): FakeHttp => {
                    const http = base();
                    http.routes[`${IDENTITY}/auth/sendPhoneTicket`] = () => {
                        sends += 1;
                        return JSON.stringify(
                            sends === 1 ? { code: 87001, captchaUrl: '/pass/getCode' } : { code: 0 },
                        );
                    };
                    return http;
                };
                const first = await loginSendCode('sms', undefined, make);
                expect(first.state).toBe('captcha');
                expect(Array.from(readFileSync(first.captcha_image as string))).toStrictEqual([
                    0x89,
                    ...utf8('PNGcaptcha'),
                ]);
                expect(statSync(first.captcha_image as string).mode & 0o777).toBe(0o600);
                const logins = log.filter((entry) => entry.url.endsWith('/pass/serviceLoginAuth2')).length;
                const again = await loginSendCode(undefined, 'AbC12', make);
                expect(again.state).toBe('code_sent');
                expect(log.filter((entry) => entry.url.endsWith('/pass/serviceLoginAuth2')).length).toBe(
                    logins,
                );
                expect(log[log.length - 1]?.form?.icode).toBe('AbC12');
            });
        });
    });

    await describe('the account API', async () => {
        const SAFE = 'https://api.account.xiaomi.com/pass/v2/safe';
        const SAFE_SERVICE = {
            ssecurity: SSECURITY,
            cookies: { serviceToken: 'st', userId: '42' },
            deviceId: 'dev1',
            userId: '42',
            cUserId: 'cu',
        };

        function passportAnswer(answer: Record<string, unknown>): string {
            return base64Encode(aesCbcEncrypt(utf8(JSON.stringify(answer)), base64Decode(SSECURITY)));
        }

        class FakePassportHttp {
            answers: Record<string, string>;
            log: {
                method: string;
                url: string;
                form?: Record<string, string>;
                cookies?: Record<string, string>;
                headers?: Record<string, string>;
            }[];
            jar: Record<string, string>;

            constructor(
                answers: Record<string, string>,
                log: FakePassportHttp['log'],
                jar: Record<string, string> = {},
            ) {
                this.answers = answers;
                this.log = log;
                this.jar = jar;
            }

            async request(
                method: string,
                url: string,
                options: {
                    form?: Record<string, string>;
                    cookies?: Record<string, string>;
                    headers?: Record<string, string>;
                } = {},
            ): Promise<string> {
                this.log.push({
                    method,
                    url,
                    form: options.form,
                    cookies: options.cookies,
                    headers: options.headers,
                });
                if (url.startsWith(SAFE))
                    return this.answers[url.split('/pass/v2/safe')[1] as string] as string;
                if (url.includes('/pass/serviceLogin')) {
                    return start({
                        nonce: 'n',
                        ssecurity: SSECURITY,
                        location: 'https://account.xiaomi.com/cb',
                    });
                }
                if (url.startsWith('https://account.xiaomi.com/cb')) {
                    this.jar.serviceToken = 'st';
                    this.jar.cUserId = 'cu';
                    return '';
                }
                throw new Error(`unexpected request ${url}`);
            }

            async fetch(): Promise<Uint8Array> {
                this.jar.ick = 'ick-1';
                return Uint8Array.from([0x89, ...utf8('PNG-picture')]);
            }

            cookies(): Record<string, string> {
                return { ...this.jar };
            }

            exportCookies() {
                return Object.entries(this.jar).map(([name, value]) => ({
                    name,
                    value,
                    domain: '',
                    path: '/',
                    secure: false,
                    expires: null,
                }));
            }

            importCookies(cookies: readonly { name?: string; value?: string }[]): void {
                for (const cookie of cookies) {
                    if (cookie.name !== undefined && cookie.value !== undefined)
                        this.jar[cookie.name] = cookie.value;
                }
            }
        }

        function api(
            answers: Record<string, string>,
            log: FakePassportHttp['log'],
            jar?: Record<string, string>,
        ): PassportApi {
            return new PassportApi(SAFE_SERVICE, (() => new FakePassportHttp(answers, log, jar)) as never);
        }

        await it('posts the ticket as an encrypted form with the service cookies', async () => {
            const log: FakePassportHttp['log'] = [];
            await api(
                { '/user/sendModifySafePhoneTicket': passportAnswer({ code: 0, description: 'OK' }) },
                log,
            ).sendPhoneTicket('+491701234567');
            const sent = log[0] as NonNullable<FakePassportHttp['log'][number]>;
            expect(sent.cookies).toStrictEqual({ serviceToken: 'st', cUserId: 'cu' });
            expect(sent.headers).toBe(undefined);
            const key = base64Decode(SSECURITY);
            expect(new TextDecoder().decode(aesCbcDecrypt(base64Decode(sent.form?.sid as string), key))).toBe(
                'passportapi',
            );
            expect(
                new TextDecoder().decode(aesCbcDecrypt(base64Decode(sent.form?.userId as string), key)),
            ).toBe('42');
            expect('signature' in (sent.form ?? {})).toBe(true);
            expect(JSON.stringify(sent.form).includes('serviceToken')).toBe(false);
        });

        await it('carries the CAPTCHA as icode, ick cookie and vToken header', async () => {
            const log: FakePassportHttp['log'] = [];
            await api(
                { '/user/sendModifySafePhoneTicket': passportAnswer({ code: 0 }) },
                log,
            ).sendPhoneTicket('+491701234567', 'abcd', 'ick-1', 'VT');
            const sent = log[0] as NonNullable<FakePassportHttp['log'][number]>;
            expect(sent.cookies?.ick).toBe('ick-1');
            expect(sent.headers).toStrictEqual({ vToken: 'VT' });
            expect(
                new TextDecoder().decode(
                    aesCbcDecrypt(base64Decode(sent.form?.icode as string), base64Decode(SSECURITY)),
                ),
            ).toBe('abcd');
        });

        await it('reports a CAPTCHA code with its type and absolute URL', async () => {
            for (const code of [87001, 20031]) {
                let caught: unknown;
                try {
                    await api(
                        {
                            '/user/sendModifySafePhoneTicket': passportAnswer({
                                code,
                                description: 'need captcha',
                                info: '/pass/getCode?icodeType=antispam',
                                type: 'captcha',
                            }),
                        },
                        [],
                    ).sendPhoneTicket('+491701234567');
                } catch (error) {
                    caught = error;
                }
                expect(caught instanceof PassportCaptcha).toBe(true);
                expect([(caught as PassportCaptcha).code, (caught as PassportCaptcha).kind]).toStrictEqual([
                    code,
                    'captcha',
                ]);
                expect((caught as PassportCaptcha).url).toBe(`${ACCOUNT}/pass/getCode?icodeType=antispam`);
            }
        });

        await it('defaults the CAPTCHA type to the slider', async () => {
            let caught: unknown;
            try {
                await api(
                    { '/user/sendModifySafePhoneTicket': passportAnswer({ code: 87001, description: 'd' }) },
                    [],
                ).sendPhoneTicket('+491701234567');
            } catch (error) {
                caught = error;
            }
            expect((caught as PassportCaptcha).kind).toBe('manMachine');
            expect((caught as PassportCaptcha).url).toBe(undefined);
        });

        await it('keeps the real code and description of other refusals', async () => {
            let caught: unknown;
            try {
                await api(
                    {
                        '/user/sendModifySafePhoneTicket': passportAnswer({
                            code: 21017,
                            description: 'phone in use',
                        }),
                    },
                    [],
                ).sendPhoneTicket('+491701234567');
            } catch (error) {
                caught = error;
            }
            expect([(caught as PassportError).code, (caught as PassportError).description]).toStrictEqual([
                21017,
                'phone in use',
            ]);
            expect((caught as Error).message.includes('21017')).toBe(true);
            expect((caught as Error).message.includes('phone in use')).toBe(true);
        });

        await it('binds with the ticket and the replace flag, never echoing the ticket', async () => {
            const log: FakePassportHttp['log'] = [];
            let caught: unknown;
            try {
                await api(
                    { '/user/modifySafePhone': passportAnswer({ code: 70014, description: 'wrong ticket' }) },
                    log,
                ).bindPhone('+491701234567', ' 123456 ', true);
            } catch (error) {
                caught = error;
            }
            expect((caught as Error).message.includes('123456')).toBe(false);
            const form = log[0]?.form as Record<string, string>;
            const key = base64Decode(SSECURITY);
            expect(new TextDecoder().decode(aesCbcDecrypt(base64Decode(form.ticket as string), key))).toBe(
                '123456',
            );
            expect(new TextDecoder().decode(aesCbcDecrypt(base64Decode(form.replace as string), key))).toBe(
                'true',
            );
            expect('authST' in form).toBe(false);
        });

        await it('refuses a malformed ticket without a request', async () => {
            const log: FakePassportHttp['log'] = [];
            let refused = false;
            try {
                await api({}, log).bindPhone('+491701234567', '12');
            } catch {
                refused = true;
            }
            expect(refused).toBe(true);
            expect(log).toStrictEqual([]);
        });

        await it('refuses a service session without a token', () => {
            let refused = false;
            try {
                new PassportApi({ ...SAFE_SERVICE, cookies: {} });
            } catch {
                refused = true;
            }
            expect(refused).toBe(true);
        });
    });
};
