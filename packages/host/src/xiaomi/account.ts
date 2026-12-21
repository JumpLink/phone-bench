// The Xiaomi account login and the signed APIs, standard library only.
//
// WHAT THIS TALKS TO. Exactly two kinds of hosts: account.xiaomi.com
// (login, region) and the regional unlock server (ZONES). Credentials go
// to account.xiaomi.com and nowhere else; nothing here logs a parameter,
// and no message carries a password, a token, a cookie or a code.
//
// The wire format is the one of the official Mi Unlock client and its
// open-source re-implementation MiUnlockTool (Apache-2.0). The pure half
// (the cipher, the signatures, the cookie jar) is in @phone-bench/core;
// this module is the conversation: HTTP, the login chain, the two APIs.

import {
    ACCOUNT,
    BenchError,
    CLIENT_VERSION,
    CODE_CAPTCHA,
    CODE_PATTERN,
    CODE_TOO_MANY_TICKETS,
    CODE_WRONG_TICKET,
    PASSPORT_SID,
    SID,
    ZONES,
    absoluteAccountUrl,
    base64Encode,
    decodePassport,
    decodeResponse,
    hex,
    lenientJson,
    md5,
    onAccountHost,
    phoneForServer,
    queryParams,
    sha1,
    signPassport,
    signRequest,
    startJson,
    utf8,
} from '@phone-bench/core';
import type { Cookie } from '@phone-bench/core';
import { XiaomiError } from '@phone-bench/core';

import { Http } from './http.js';
import type { HttpLike } from './http.js';
import { readPrivate, removeFile, writePrivate } from '../private-files.js';
import { PENDING_TTL, captchaPath, pendingPath } from './session.js';

/** A function that makes a fresh HTTP client; a test passes a scripted one. */
export type HttpFactory = () => HttpLike;

const SERVICELOGIN = `${ACCOUNT}/pass/serviceLogin`;
const SERVICELOGIN_AUTH2 = `${ACCOUNT}/pass/serviceLoginAuth2`;
const REGION_URL = `${ACCOUNT}/pass/user/login/region`;
const IDENTITY = `${ACCOUNT}/identity`;

/** The account API that binds a phone number. */
export const SAFE = 'https://api.account.xiaomi.com/pass/v2/safe';

/** The two channels a second-step code can come by. */
const CHANNELS = {
    sms: { flag: 4, send: 'sendPhoneTicket', verify: 'verifyPhone', masked: 'maskedPhone' },
    email: { flag: 8, send: 'sendEmailTicket', verify: 'verifyEmail', masked: 'maskedEmail' },
} as const;

/** A code channel. */
export type Channel = keyof typeof CHANNELS;

const FLAGS: Record<number, Channel> = { 4: 'sms', 8: 'email' };

/** What a login leaves behind: the long-lived cookies. */
export interface XiaomiSession {
    readonly userId: string;
    readonly passToken: string;
    readonly deviceId: string;
}

/** A service session: the per-run cookies plus the key the signatures use. */
export interface ServiceSession {
    readonly ssecurity: string;
    readonly cookies: Record<string, string>;
    readonly deviceId: string;
    readonly userId: string;
    readonly cUserId: string;
}

/** The second step needed a code; `verification` is how to get one. */
export class SecondStepRequired extends XiaomiError {
    readonly verification: Verification;

    constructor(verification: Verification) {
        super('Xiaomi account asks for a second step (SMS or e-mail code)');
        this.name = 'SecondStepRequired';
        this.verification = verification;
    }
}

/** Sending the code needs a CAPTCHA answer from a person; `image` is the picture. */
export class CaptchaRequired extends XiaomiError {
    readonly url: string | undefined;
    readonly image: Uint8Array;

    constructor(url: string | undefined, image: Uint8Array) {
        super('Xiaomi asks for a CAPTCHA before it sends the code');
        this.name = 'CaptchaRequired';
        this.url = url;
        this.image = image;
    }
}

/**
 * Logs in with the account name and the password.
 *
 * The password is hashed (MD5, upper-case hex: what the account server
 * expects) at once and only ever goes to account.xiaomi.com over HTTPS.
 * A second factor raises SecondStepRequired, which carries the
 * Verification to continue with; a CAPTCHA is an error with its image URL.
 */
export async function passwordLogin(
    user: string,
    password: string,
    httpFactory: HttpFactory = () => new Http(),
): Promise<XiaomiSession> {
    const http = httpFactory();
    const params = { sid: SID, checkSafeAddress: 'True', _json: 'True' };
    const start = startJson(await http.request('GET', SERVICELOGIN, { params }));
    const form: Record<string, string> = { ...params };
    for (const key of ['serviceParam', 'qs', 'callback', '_sign']) {
        form[key] = typeof start[key] === 'string' ? (start[key] as string) : '';
    }
    form.user = user;
    form.hash = hex(md5(utf8(password))).toUpperCase();
    const answer = startJson(await http.request('POST', SERVICELOGIN_AUTH2, { form }));
    const code = answer.code;
    if (code === 70016) {
        throw new XiaomiError('Xiaomi account: wrong account name or password');
    }
    if (code === CODE_CAPTCHA) {
        const url = absoluteAccountUrl(answer.captchaUrl);
        throw new XiaomiError(
            `Xiaomi account asks for a CAPTCHA at the password step (${url ?? 'no image URL'}); ` +
                'log in once in a browser from this network, then retry',
        );
    }
    if (typeof answer.notificationUrl === 'string' && answer.notificationUrl !== '') {
        throw new SecondStepRequired(new Verification(http, answer.notificationUrl));
    }
    return sessionFrom(http, code);
}

function sessionFrom(http: HttpLike, code: unknown): XiaomiSession {
    const cookies = http.cookies();
    const missing = ['deviceId', 'passToken', 'userId'].filter((name) => cookies[name] === undefined);
    if (missing.length > 0) {
        throw new XiaomiError(`login gave no ${missing.join(', ')} cookie (result code ${String(code)})`);
    }
    return {
        userId: cookies.userId as string,
        passToken: cookies.passToken as string,
        deviceId: cookies.deviceId as string,
    };
}

/**
 * One second-step attempt.
 *
 * All its state is the cookie jar and the notification URL: the identity
 * pages of Xiaomi's web login carry it in cookies, and the URL names the
 * context and the service.
 */
export class Verification {
    readonly http: HttpLike;
    readonly notificationUrl: string;
    channel: Channel | undefined;
    readonly created: number;
    readonly context: string;
    readonly sid: string;
    icode = '';

    constructor(http: HttpLike, notificationUrl: string, channel?: Channel, created?: number) {
        if (!onAccountHost(notificationUrl)) {
            // The jar holds the login cookies; they go to account.xiaomi.com only.
            throw new XiaomiError(
                `the second step points to ${/^[a-z]+:\/\/([^/?#]*)/i.exec(notificationUrl)?.[1]?.replace(/^.*@/, '') || '?'}, not account.xiaomi.com`,
            );
        }
        this.http = http;
        this.notificationUrl = notificationUrl;
        this.channel = channel;
        this.created = created ?? Date.now() / 1000;
        const query = queryParams(notificationUrl);
        this.context = query.context ?? '';
        // The identity page of a service call names its own sid (passportapi for a phone bind).
        this.sid = query.sid ?? SID;
    }

    private params(extra: Record<string, string> = {}): Record<string, string> {
        return { sid: this.sid, context: this.context, _locale: 'en_US', ...extra };
    }

    /** The channels Xiaomi offers, with their masked targets, in its order. */
    async options(): Promise<{ channel: Channel; target: string | undefined }[]> {
        await this.http.request('GET', this.notificationUrl);
        const listing = lenientJson(
            await this.http.request('GET', `${IDENTITY}/list`, { params: this.params() }),
        );
        const flags: unknown[] = Array.isArray(listing.options) ? listing.options : [listing.flag];
        const found: { channel: Channel; target: string | undefined }[] = [];
        for (const flag of flags) {
            const name = FLAGS[Number(flag)];
            if (name !== undefined && !found.some((entry) => entry.channel === name)) {
                found.push({ channel: name, target: await this.masked(name) });
            }
        }
        if (found.length === 0) {
            throw new XiaomiError(
                `Xiaomi offers no SMS or e-mail code for this login (options ${JSON.stringify(flags)})`,
            );
        }
        return found;
    }

    private async masked(channel: Channel): Promise<string | undefined> {
        const spec = CHANNELS[channel];
        let answer: Record<string, unknown>;
        try {
            answer = lenientJson(
                await this.http.request('GET', `${IDENTITY}/auth/${spec.verify}`, {
                    params: this.params({ _flag: String(spec.flag), _json: 'true', mask: '0' }),
                }),
            );
        } catch {
            return undefined;
        }
        const masked = answer[spec.masked];
        return typeof masked === 'string' && masked !== '' ? masked : undefined;
    }

    /** Has Xiaomi send the code by `channel`; `captcha` answers a CAPTCHA. */
    async sendCode(channel: Channel, captcha = ''): Promise<void> {
        this.channel = channel;
        const form = { retry: '0', icode: captcha, _json: 'true', ick: this.http.cookies().ick ?? '' };
        const answer = lenientJson(
            await this.http.request('POST', `${IDENTITY}/auth/${CHANNELS[channel].send}`, {
                params: this.params({ _dc: String(Math.trunc(Date.now())), mask: '0' }),
                form,
            }),
        );
        const code = answer.code;
        if (code === 0) return;
        if (code === CODE_CAPTCHA) {
            const url = absoluteAccountUrl(answer.captchaUrl);
            let image: Uint8Array = new Uint8Array(0);
            if (url !== undefined && onAccountHost(url)) {
                // Same jar: the image sets the `ick` cookie its answer is checked against.
                try {
                    image = await this.http.fetch('GET', url, { limit: 1 << 20 });
                } catch {
                    image = new Uint8Array(0);
                }
            }
            throw new CaptchaRequired(url, image);
        }
        if (code === CODE_TOO_MANY_TICKETS) {
            throw new XiaomiError('Xiaomi sent too many codes to this account; wait and try later');
        }
        throw new XiaomiError(
            `Xiaomi did not send the code (result code ${String(code)}): ` +
                String(answer.tips ?? answer.description ?? '').slice(0, 200),
        );
    }

    /** Hands in the code; returns the server's `location`. The code is never in an error. */
    private async postVerify(code: string): Promise<string> {
        const trimmed = code.trim();
        if (!CODE_PATTERN.test(trimmed)) {
            throw new XiaomiError('that does not look like a Xiaomi code (4 to 12 letters or digits)');
        }
        if (this.channel === undefined) {
            throw new XiaomiError('no code was requested in this login; send one first');
        }
        const spec = CHANNELS[this.channel];
        const flag = String(spec.flag);
        const form = {
            _flag: flag,
            ticket: trimmed,
            trust: 'true',
            _json: 'true',
            ick: this.http.cookies().ick ?? '',
        };
        const answer = lenientJson(
            await this.http.request('POST', `${IDENTITY}/auth/${spec.verify}`, {
                params: this.params({ _flag: flag, _json: 'true', mask: '0' }),
                form,
            }),
        );
        const result = answer.code;
        if (result === CODE_WRONG_TICKET) {
            throw new XiaomiError('Xiaomi did not accept the code; check it or request a new one');
        }
        const absolute =
            typeof answer.location === 'string' ? absoluteAccountUrl(answer.location) : undefined;
        if (result !== 0 || absolute === undefined || !onAccountHost(absolute)) {
            throw new XiaomiError(`Xiaomi did not accept the code (result code ${String(result)})`);
        }
        return absolute;
    }

    /** Hands in the code; returns the session. */
    async verify(code: string): Promise<XiaomiSession> {
        const location = await this.postVerify(code);
        // result/check -> serviceLoginAuth2/end (sets passToken) -> the service.
        await this.http.request('GET', location);
        return sessionFrom(this.http, 0);
    }

    /**
     * Hands in the code of an identity check for an API call; returns its `authST`.
     *
     * The app reads authST as the `serviceToken` cookie that the redirect
     * chain after the code sets (its CookieLoginUrlInterceptor). The chain is
     * walked one hop at a time, only on account.xiaomi.com, and stops at the
     * first serviceToken. Its last link is the API call itself (a plain GET of
     * modifySafePhone), which is never requested from here.
     */
    async identityToken(code: string, hops = 8): Promise<string> {
        if (this.http.step === undefined) {
            throw new XiaomiError('this HTTP client cannot follow a redirect one hop at a time');
        }
        let url = await this.postVerify(code);
        for (let hop = 0; hop < hops; hop += 1) {
            const next = await this.http.step(url);
            const token = this.http.cookies().serviceToken;
            if (token !== undefined && token !== '') return token;
            if (next === undefined || !onAccountHost(next)) break;
            url = next;
        }
        throw new XiaomiError('the identity check gave no service token (authST)');
    }

    /** This attempt as plain data, for the pending file. */
    toState(): Record<string, unknown> {
        return {
            version: 1,
            created: this.created,
            notification_url: this.notificationUrl,
            channel: this.channel ?? null,
            cookies: this.http.exportCookies(),
        };
    }

    /** Rebuilds an attempt from `toState`. */
    static fromState(
        state: Record<string, unknown>,
        httpFactory: HttpFactory = () => new Http(),
    ): Verification {
        const http = httpFactory();
        http.importCookies(Array.isArray(state.cookies) ? (state.cookies as Partial<Cookie>[]) : []);
        const channel = state.channel;
        return new Verification(
            http,
            typeof state.notification_url === 'string' ? state.notification_url : '',
            channel === 'sms' || channel === 'email' ? channel : undefined,
            typeof state.created === 'number' ? state.created : undefined,
        );
    }
}

/** Saves the half-finished login, 0600. */
export function savePending(verification: Verification, path: string = pendingPath()): string {
    return writePrivate(path, JSON.stringify(verification.toState()));
}

/**
 * Loads the half-finished login; an expired one is deleted and refused.
 *
 * It opens nothing without the code, but it is still a half-finished
 * login: 0600, ten minutes, deleted when used.
 */
export function loadPending(
    httpFactory: HttpFactory = () => new Http(),
    path: string = pendingPath(),
    now: () => number = () => Date.now() / 1000,
): Verification {
    let text: string | undefined;
    try {
        text = readPrivate(path);
    } catch (error) {
        if (error instanceof BenchError) throw error;
        throw new XiaomiError('the pending Xiaomi login could not be read; send a new code');
    }
    if (text === undefined) {
        throw new XiaomiError('no pending Xiaomi login; run `phone-bench xiaomi login --send-code` first');
    }
    let state: unknown;
    try {
        state = JSON.parse(text);
    } catch {
        deletePending(path);
        throw new XiaomiError('the pending Xiaomi login was unreadable and is deleted; send a new code');
    }
    const record = state as Record<string, unknown>;
    if (
        state === null ||
        typeof state !== 'object' ||
        record.version !== 1 ||
        typeof record.created !== 'number' ||
        now() - record.created > PENDING_TTL
    ) {
        deletePending(path);
        throw new XiaomiError('the pending Xiaomi login has expired; send a new code');
    }
    return Verification.fromState(record, httpFactory);
}

/** Deletes the pending login and its CAPTCHA picture. */
export function deletePending(path: string = pendingPath()): void {
    removeFile(path);
    if (path === pendingPath()) removeFile(captchaPath());
}

/**
 * Trades the long-lived passToken for this run's service cookies and `ssecurity`.
 *
 * `sid` is the service: the unlock API by default, `passportapi` for the
 * account's own phone binding.
 */
export async function openService(
    session: XiaomiSession,
    httpFactory: HttpFactory = () => new Http(),
    sid: string = SID,
): Promise<ServiceSession> {
    const cookies = { userId: session.userId, passToken: session.passToken, deviceId: session.deviceId };
    const params = { sid, checkSafeAddress: 'True', _json: 'True' };
    const info = startJson(await httpFactory().request('GET', SERVICELOGIN, { params, cookies }));
    // The real server answers `nonce` as a NUMBER, and Python only checks that
    // it is truthy before interpolating it into the signed string. Requiring a
    // string here turned a valid session into "expired" (found on the phone).
    const nonce = info.nonce;
    const ssecurity = info.ssecurity;
    const location = info.location;
    if (!nonce || typeof ssecurity !== 'string' || !ssecurity || typeof location !== 'string' || !location) {
        throw new XiaomiError('the saved Xiaomi session has expired; log in again');
    }
    const clientSign = quotePath(base64Encode(sha1(utf8(`nonce=${String(nonce)}&${ssecurity}`))));
    const follow = httpFactory();
    await follow.request('GET', `${location}&clientSign=${clientSign}`);
    const serviceCookies = follow.cookies();
    return {
        ssecurity,
        cookies: serviceCookies,
        deviceId: session.deviceId,
        userId: serviceCookies.userId ?? session.userId,
        cUserId: typeof info.cUserId === 'string' ? info.cUserId : (serviceCookies.cUserId ?? ''),
    };
}

/** `urllib.parse.quote` with its default safe `/`: the signature in a URL. */
function quotePath(text: string): string {
    return encodeURIComponent(text).replace(/%2F/g, '/');
}

/** The account's region code, or `undefined` when the server does not say. */
export async function accountRegion(
    session: XiaomiSession,
    httpFactory: HttpFactory = () => new Http(),
): Promise<string | undefined> {
    const cookies = { userId: session.userId, passToken: session.passToken, deviceId: session.deviceId };
    try {
        const answer = startJson(await httpFactory().request('GET', REGION_URL, { cookies }));
        const data = answer.data;
        const region =
            data !== null && typeof data === 'object' ? (data as Record<string, unknown>).region : undefined;
        return typeof region === 'string' && region !== '' ? region : undefined;
    } catch (error) {
        if (error instanceof XiaomiError) return undefined;
        throw error;
    }
}

/** Signed calls to one regional unlock server with one service session. */
export class UnlockApi {
    readonly domain: string;
    readonly service: ServiceSession;
    readonly httpFactory: HttpFactory;

    constructor(
        zone: string,
        service: ServiceSession,
        httpFactory: HttpFactory = () => new Http(),
        domain?: string,
    ) {
        if (domain === undefined && !(zone in ZONES)) {
            throw new XiaomiError(`unknown data centre zone ${zone}`);
        }
        this.domain = domain ?? ZONES[zone as keyof typeof ZONES];
        this.service = service;
        this.httpFactory = httpFactory;
    }

    /** One signed call; the answer is decoded and must carry a code. */
    async call(path: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
        const post = signRequest(path, params, this.service.ssecurity);
        const text = await this.httpFactory().request('POST', this.domain + path, {
            params: post,
            cookies: this.service.cookies,
        });
        if (text.trim() === '') {
            throw new XiaomiError('empty answer from the unlock server');
        }
        return decodeResponse(text, this.service.ssecurity);
    }

    /** A one-time nonce; every call spends one. */
    async nonce(): Promise<string> {
        const r = randomText('abcdefghijklmnopqrstuvwxyz', 16);
        const answer = await this.call('/api/v2/nonce', { r });
        if (answer.code !== 0 || typeof answer.nonce !== 'string' || answer.nonce === '') {
            throw new XiaomiError(`nonce refused (code ${String(answer.code)})`);
        }
        return answer.nonce;
    }

    /** Whether unlocking wipes user data, and the server's notice. */
    async deviceClear(product: string): Promise<Record<string, unknown>> {
        return this.call('/api/v2/unlock/device/clear', {
            appId: '1',
            data: { product },
            nonce: await this.nonce(),
        });
    }

    /**
     * The unlock request.
     *
     * Code 0 carries `encryptData`, the server's signature of the device
     * token; code 20036 says how long the waiting period still runs.
     */
    async ahaUnlock(product: string, deviceToken: string): Promise<Record<string, unknown>> {
        const data = {
            clientId: '2',
            clientVersion: CLIENT_VERSION,
            deviceInfo: { boardVersion: '', deviceName: '', product, socId: '' },
            deviceToken,
            language: 'en',
            operate: 'unlock',
            pcId: hex(md5(utf8(this.service.deviceId))),
            region: '',
            uid: this.service.userId,
        };
        // A nonce works once; device_clear spent the one before it.
        return this.call('/api/v3/ahaUnlock', { appId: '1', data, nonce: await this.nonce() });
    }
}

/** The account server answered with a result code other than 0; both are kept. */
export class PassportError extends XiaomiError {
    readonly code: unknown;
    readonly description: string;

    constructor(code: unknown, description: string) {
        super(`Xiaomi refused (result code ${String(code)}): ${description.slice(0, 200)}`);
        this.name = 'PassportError';
        this.code = code;
        this.description = description;
    }
}

/** Code 2: the account wants an identity check (an e-mail or SMS code) before this call. */
export class PassportIdentity extends PassportError {
    readonly url: string;

    constructor(description: string, url: string) {
        super(2, description);
        this.name = 'PassportIdentity';
        this.url = url;
    }
}

/** The server wants a human check before it sends the code; `url` shows it. */
export class PassportCaptcha extends PassportError {
    readonly url: string | undefined;
    readonly kind: string;

    constructor(code: unknown, description: string, url: string | undefined, kind: string) {
        super(code, description);
        this.name = 'PassportCaptcha';
        this.url = url;
        this.kind = kind;
    }
}

/** The codes that mean "a human check is needed". */
export const CODE_NEED_CAPTCHA: readonly number[] = [CODE_CAPTCHA, 20031];

/** Signed calls to the account API that binds a phone number. */
export class PassportApi {
    readonly service: ServiceSession;
    readonly httpFactory: HttpFactory;
    readonly cookies: Record<string, string>;

    constructor(service: ServiceSession, httpFactory: HttpFactory = () => new Http()) {
        const token = service.cookies.serviceToken;
        if (token === undefined || token === '') {
            throw new XiaomiError(`the account gave no service token for ${PASSPORT_SID}`);
        }
        this.service = service;
        this.httpFactory = httpFactory;
        this.cookies = { serviceToken: token, cUserId: service.cUserId || service.userId };
    }

    /** One signed form call, with an optional CAPTCHA cookie and slider token. */
    async call(
        path: string,
        params: Record<string, string>,
        ick = '',
        vtoken = '',
    ): Promise<Record<string, unknown>> {
        const url = SAFE + path;
        const form = signPassport(
            url,
            {
                userId: this.service.userId,
                sid: PASSPORT_SID,
                _locale: 'en_US',
                transId: randomText('abcdefghijklmnopqrstuvwxyz0123456789', 15),
                ...params,
            },
            this.service.ssecurity,
        );
        const cookies = { ...this.cookies, ...(ick !== '' ? { ick } : {}) };
        const text = await this.httpFactory().request('POST', url, {
            form,
            cookies,
            headers: vtoken !== '' ? { vToken: vtoken } : undefined,
        });
        const answer = decodePassport(text, this.service.ssecurity);
        const code = answer.code;
        if (code === 0) return answer;
        let description = String(answer.description ?? answer.desc ?? '');
        if (typeof code === 'number' && CODE_NEED_CAPTCHA.includes(code)) {
            const info = answer.info;
            throw new PassportCaptcha(
                code,
                description,
                typeof info === 'string' ? absoluteAccountUrl(info) : undefined,
                typeof answer.type === 'string' && answer.type !== '' ? answer.type : 'manMachine',
            );
        }
        if (code === 2) {
            const url = absoluteAccountUrl(answer.url) ?? absoluteAccountUrl(answer.notificationUrl);
            if (url !== undefined && onAccountHost(url)) throw new PassportIdentity(description, url);
        }
        if (code === CODE_TOO_MANY_TICKETS && description === '') {
            description = 'too many codes sent; wait and try later';
        }
        throw new PassportError(code, description);
    }

    /** Has Xiaomi text a code to `phone` (international form). Sends an SMS. */
    async sendPhoneTicket(
        phone: string,
        captcha = '',
        ick = '',
        vtoken = '',
    ): Promise<Record<string, unknown>> {
        return this.call(
            '/user/sendModifySafePhoneTicket',
            { phone: phoneForServer(phone), icode: captcha },
            ick,
            vtoken,
        );
    }

    /** Binds `phone` to the account with the code that came by SMS. Changes the account. */
    async bindPhone(
        phone: string,
        ticket: string,
        replace = false,
        authSt = '',
    ): Promise<Record<string, unknown>> {
        const trimmed = ticket.trim();
        if (!CODE_PATTERN.test(trimmed)) {
            throw new XiaomiError('that does not look like a Xiaomi code (4 to 12 letters or digits)');
        }
        return this.call('/user/modifySafePhone', {
            phone: phoneForServer(phone),
            ticket: trimmed,
            replace: replace ? 'true' : 'false',
            authST: authSt,
        });
    }
}

/** The identity check named by `url`, signed in with the saved session's cookies. */
export function identityVerification(
    session: XiaomiSession,
    url: string,
    httpFactory: HttpFactory = () => new Http(),
): Verification {
    const http = httpFactory();
    http.importCookies(
        (['userId', 'passToken', 'deviceId'] as const).map((name) => ({
            name,
            value: session[name],
            domain: '.account.xiaomi.com',
            path: '/',
            secure: true,
            expires: null,
        })),
    );
    return new Verification(http, url);
}

/** Random text from an alphabet; the nonce and the transaction id. */
export function randomText(alphabet: string, length: number): string {
    const values = new Uint32Array(length);
    // GJS has no `crypto`; Math.random is what the Python prototype uses (random.choices).
    for (let i = 0; i < length; i += 1) values[i] = Math.floor(Math.random() * alphabet.length);
    return Array.from(values, (value) => alphabet.charAt(value)).join('');
}
