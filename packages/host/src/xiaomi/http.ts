// The HTTP conversation of the Xiaomi login, with its own cookie jar.
//
// WHY NOT THE BENCH'S `httpGet`. The login is not a download: it POSTs
// forms, it reads the `Location` of a redirect, and it carries cookies
// from hop to hop. And the redirects are followed HERE, one hop at a time,
// because each hop may set a cookie the next one needs (`passToken`,
// `serviceToken`) and libsoup would hide the intermediate answers.
//
// WHAT NEVER LEAVES. An error names the host and the status, never the
// URL: the URL of a signed call carries the session key and the encrypted
// parameters.

import { USER_AGENT, resolveUrl, urlHost, withParams } from '@phone-bench/core';
import type { Cookie, CookieJar } from '@phone-bench/core';
import { CookieJar as Jar } from '@phone-bench/core';

import { httpRequest } from '../http.js';
import type { HttpRequest, HttpResponse } from '../http.js';

/** The error a failed HTTP step raises. */
export class XiaomiHttpError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'XiaomiHttpError';
    }
}

/** What one request takes, besides the method and the URL. */
export interface RequestOptions {
    /** Query parameters, appended to the URL. */
    readonly params?: Record<string, string>;
    /** A form body; its presence makes the request a form POST. */
    readonly form?: Record<string, string>;
    /** Cookies that replace the jar's for this request (they stay on their host). */
    readonly cookies?: Record<string, string>;
    /** The user agent, `XiaomiPCSuite` by default. */
    readonly userAgent?: string;
    /** Extra headers. */
    readonly headers?: Record<string, string>;
}

/** The part of the client the flows need; tests pass a scripted stand-in. */
export interface HttpLike {
    request(method: string, url: string, options?: RequestOptions): Promise<string>;
    fetch(method: string, url: string, options?: RequestOptions & { limit?: number }): Promise<Uint8Array>;
    step?(url: string, userAgent?: string): Promise<string | undefined>;
    cookies(): Record<string, string>;
    exportCookies(): Cookie[];
    importCookies(cookies: readonly Partial<Cookie>[]): void;
}

/** One HTTP exchange; a test passes a scripted one. */
export type Transport = (request: HttpRequest) => Promise<HttpResponse>;

/** A tiny HTTP client with its own cookie jar; one instance per login phase. */
export class Http implements HttpLike {
    /** The cookies of this conversation. */
    readonly jar: CookieJar = new Jar();
    /** How long one request waits, in milliseconds. */
    readonly timeoutMs: number;
    /** How a request is sent. */
    readonly transport: Transport;

    constructor(timeoutMs = 30_000, transport: Transport = httpRequest) {
        this.timeoutMs = timeoutMs;
        this.transport = transport;
    }

    /**
     * One GET without following a redirect; the cookies of its answer land
     * in the jar. Returns the absolute `Location` of a redirect, else `undefined`.
     */
    async step(url: string, userAgent: string = USER_AGENT): Promise<string | undefined> {
        const answer = await this.exchange('GET', url, { userAgent }, true);
        if (answer.status >= 300 && answer.status < 400) {
            const location = answer.headers.location;
            if (location !== undefined && location !== '') return resolveUrl(url, location);
        }
        if (answer.status < 200 || answer.status >= 300) {
            throw new XiaomiHttpError(`HTTP ${answer.status} from ${urlHost(url)}`);
        }
        return undefined;
    }

    /** A request that follows redirects; the body as text. */
    async request(method: string, url: string, options: RequestOptions = {}): Promise<string> {
        const answer = await this.exchange(method, url, options, false);
        return new TextDecoder('utf-8', { fatal: false }).decode(answer.body);
    }

    /** A request that follows redirects; the body as bytes, cut at `limit`. */
    async fetch(method: string, url: string, options: RequestOptions & { limit?: number } = {}): Promise<Uint8Array> {
        const answer = await this.exchange(method, url, options, false);
        return options.limit !== undefined ? answer.body.slice(0, options.limit) : answer.body;
    }

    /** The jar as name -> value. */
    cookies(): Record<string, string> {
        return this.jar.asRecord();
    }

    /** The jar as plain data, for the short-lived pending file. */
    exportCookies(): Cookie[] {
        return this.jar.export();
    }

    /** Loads cookies that `exportCookies` wrote. */
    importCookies(cookies: readonly Partial<Cookie>[]): void {
        this.jar.import(cookies);
    }

    /**
     * One request, with the redirects followed by hand.
     *
     * The explicit `cookies` (a session's `passToken`) are only sent while
     * the host stays the one they were meant for; the jar's own cookies
     * are matched per hop by domain anyway.
     */
    private async exchange(
        method: string,
        url: string,
        options: RequestOptions,
        noRedirect: boolean,
    ): Promise<HttpResponse> {
        let current = withParams(url, options.params);
        let currentMethod = method;
        let form = options.form;
        let explicit = options.cookies;
        const originHost = urlHost(current);

        for (let hop = 0; hop < 10; hop += 1) {
            const headers: Record<string, string> = { 'User-Agent': options.userAgent ?? USER_AGENT };
            if (form !== undefined) headers['Content-Type'] = 'application/x-www-form-urlencoded';
            for (const [name, value] of Object.entries(options.headers ?? {})) headers[name] = value;
            const cookieHeader =
                explicit !== undefined && Object.keys(explicit).length > 0
                    ? Object.entries(explicit)
                          .map(([name, value]) => `${name}=${value}`)
                          .join('; ')
                    : this.jar.header(current);
            if (cookieHeader !== '') headers.Cookie = cookieHeader;

            const body =
                form !== undefined
                    ? new TextEncoder().encode(
                          Object.entries(form)
                              .map(([name, value]) => `${encodeForm(name)}=${encodeForm(value)}`)
                              .join('&'),
                      )
                    : currentMethod === 'POST'
                      ? new Uint8Array(0)
                      : undefined;

            let answer: HttpResponse;
            try {
                answer = await this.transport({
                    method: currentMethod,
                    url: current,
                    headers,
                    body,
                    contentType: form !== undefined ? 'application/x-www-form-urlencoded' : undefined,
                    // Always by hand: libsoup would swallow the cookies of the hops and
                    // resend an explicit `Cookie` header to whatever host comes next.
                    noRedirect: true,
                    timeoutMs: this.timeoutMs,
                });
            } catch (error) {
                throw new XiaomiHttpError(
                    `no connection to ${urlHost(current)}: ${error instanceof Error ? error.message : String(error)}`,
                );
            }

            for (const [name, value] of answer.rawHeaders) {
                if (name.toLowerCase() === 'set-cookie') this.jar.setCookie(value, current);
            }

            const location = answer.headers.location;
            const redirect = answer.status >= 300 && answer.status < 400;
            if (noRedirect && redirect) return answer;
            if (redirect && location !== undefined) {
                const next = resolveUrl(current, location);
                if (explicit !== undefined && urlHost(next) !== originHost) explicit = undefined;
                // urllib turns a POST into a GET on 301/302/303 and drops its body.
                if (currentMethod === 'POST' && [301, 302, 303].includes(answer.status)) {
                    currentMethod = 'GET';
                    form = undefined;
                }
                current = next;
                continue;
            }
            if (answer.status < 200 || answer.status >= 300) {
                throw new XiaomiHttpError(`HTTP ${answer.status} from ${urlHost(current)}`);
            }
            return answer;
        }
        throw new XiaomiHttpError(`too many redirects from ${originHost}`);
    }
}

/** Encodes one form value like `urlencode`: plus for a space. */
function encodeForm(text: string): string {
    return encodeURIComponent(text).replace(/%20/g, '+');
}
