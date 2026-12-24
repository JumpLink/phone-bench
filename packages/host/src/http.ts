// The network: fetching the payloads.
//
// WHAT THIS IS. The bench downloads a handful of files, and two of them
// are inside archives that are much larger than the file that is wanted.
// So the network layer has three shapes:
//
//   - a plain body (`raw`),
//   - a byte range of a file (`range`), for the ZIP that holds Apple's
//     iBSS — the archive is 590 MiB and the member is 154 KiB,
//   - and a body that is read apart afterwards (`body`), for the tarball
//     that holds the openiBoot image.
//
// WHY SOUP AND NOT `fetch`. GJS has no `fetch`. The WebUSB API is the one
// web API the browser has and GJS does not; the network side of a GJS
// program is libsoup, and `gi://Soup` is what every other GJS program on
// this machine uses.
//
// THE SESSION IS SHARED. One session for the whole process, not one per
// request: a session that is dropped while a connection is still
// registered makes libsoup close the connection under the request that is
// still running. The session lives in a module-level variable, so it is
// never collected.

import { BenchError } from '@phone-bench/core';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

/** How long a request waits before it is given up on. */
export const REQUEST_TIMEOUT_MS = 60_000;

/** How many bytes one response may hold. */
export const MAX_BODY_BYTES = 64 * 1024 * 1024;

/** The session every request goes through. */
let session: Soup.Session | undefined;

/** The session, created when it is first needed. */
function httpSession(): Soup.Session {
    if (session === undefined) {
        session = new Soup.Session();
        // Soup counts in seconds.
        session.timeout = REQUEST_TIMEOUT_MS / 1000;
    }
    return session;
}

/** What a request brought back. */
export interface HttpResponse {
    /** The status code the server answered with. */
    readonly status: number;
    /** The headers the server answered with, in lower case (a repeated one keeps the last). */
    readonly headers: Record<string, string>;
    /** The headers as they came, one entry each: `Set-Cookie` repeats. */
    readonly rawHeaders: readonly (readonly [string, string])[];
    /** The body. */
    readonly body: Uint8Array;
}

/** The error a failed request raises. */
export class HttpError extends BenchError {
    /** The status code the server answered with, or 0 when there was none. */
    readonly status: number;
    /** The URL that was asked for. */
    readonly url: string;

    constructor(url: string, status: number, message: string) {
        super(message);
        this.name = 'HttpError';
        this.url = url;
        this.status = status;
    }
}

/**
 * Fetches a URL and returns the body.
 *
 * The `Range` header is passed through as it is, so the caller can ask
 * for a byte range; a server that does not honour it answers with the
 * whole file, and the caller checks the length.
 */
export async function httpGet(
    url: string,
    range?: { readonly start: number; readonly end: number },
): Promise<HttpResponse> {
    const message = Soup.Message.new('GET', url);
    if (range !== undefined) {
        message.request_headers.append('Range', `bytes=${range.start}-${range.end}`);
    }

    const bytes = await new Promise<Uint8Array>((resolve, reject) => {
        const cancellable = new Gio.Cancellable();
        httpSession().send_and_read_async(message, GLib.PRIORITY_DEFAULT, cancellable, (_source, result) => {
            try {
                const data = httpSession().send_and_read_finish(result);
                resolve(new Uint8Array(data.get_data() ?? new Uint8Array(0)));
            } catch (error) {
                reject(error);
            }
        });
    });

    const status = message.get_status();
    const headers: Record<string, string> = {};
    const rawHeaders: [string, string][] = [];
    const responseHeaders = message.get_response_headers();
    if (responseHeaders !== null) {
        responseHeaders.foreach((name: string, value: string) => {
            rawHeaders.push([name, value]);
            headers[name.toLowerCase()] = value;
        });
    }
    if (status < 200 || status >= 300) {
        throw new HttpError(url, status, `the server answered ${status} for ${url}`);
    }
    return { status, headers, rawHeaders, body: bytes };
}

/**
 * The size of a file, from a one byte range request.
 *
 * The `Content-Range` header of the answer carries the total size, which
 * is how the ZIP directory at the end of the archive is found without
 * downloading the archive.
 */
export async function httpSize(url: string): Promise<number> {
    const response = await httpGet(url, { start: 0, end: 0 });
    const contentRange = response.headers['content-range'];
    if (contentRange === undefined) {
        throw new HttpError(url, response.status, `the server sent no Content-Range for ${url}`);
    }
    const slash = contentRange.lastIndexOf('/');
    if (slash < 0) {
        throw new HttpError(url, response.status, `the Content-Range ${contentRange} names no total size`);
    }
    const total = Number.parseInt(contentRange.slice(slash + 1).trim(), 10);
    if (!Number.isFinite(total)) {
        throw new HttpError(url, response.status, `the Content-Range ${contentRange} names no total size`);
    }
    return total;
}

/** The bytes of one byte range of a file. */
export async function httpRange(url: string, start: number, end: number): Promise<Uint8Array> {
    const response = await httpGet(url, { start, end });
    return response.body;
}

/** What one general request needs. */
export interface HttpRequest {
    /** The method, e.g. `GET` or `POST`. */
    readonly method: string;
    /** The URL, with its query already encoded. */
    readonly url: string;
    /** The headers, set (replacing a header of the same name). */
    readonly headers?: Record<string, string>;
    /** The body; `undefined` sends none. */
    readonly body?: Uint8Array;
    /** The `Content-Type` of the body. */
    readonly contentType?: string;
    /** Whether a redirect answer is returned instead of followed. */
    readonly noRedirect?: boolean;
    /** How long to wait, in milliseconds. */
    readonly timeoutMs?: number;
}

/**
 * One HTTP request, whatever its answer.
 *
 * Unlike `httpGet`, a non-2xx answer is NOT an error here: the Xiaomi login
 * reads the `Location` of a 302 and the body of a 4xx, so the caller
 * decides what a status means. The `Cookie` and `Set-Cookie` headers are
 * passed through as they are.
 */
export async function httpRequest(request: HttpRequest): Promise<HttpResponse> {
    const message = Soup.Message.new(request.method, request.url);
    if (message === null) {
        throw new HttpError(request.url, 0, `the URL ${request.url} has no host`);
    }
    if (request.noRedirect === true) {
        message.set_flags(Soup.MessageFlags.NO_REDIRECT);
    }
    if (request.body !== undefined) {
        message.set_request_body_from_bytes(request.contentType ?? null, new GLib.Bytes(request.body));
    }
    for (const [name, value] of Object.entries(request.headers ?? {})) {
        message.request_headers.replace(name, value);
    }

    const session_ = httpSession();
    if (request.timeoutMs !== undefined) {
        // The session's timeout is shared; a one-off override goes on the message.
        session_.timeout = Math.ceil(request.timeoutMs / 1000);
    }

    const bytes = await new Promise<Uint8Array>((resolve, reject) => {
        const cancellable = new Gio.Cancellable();
        session_.send_and_read_async(message, GLib.PRIORITY_DEFAULT, cancellable, (_source, result) => {
            try {
                const data = session_.send_and_read_finish(result);
                resolve(new Uint8Array(data.get_data() ?? new Uint8Array(0)));
            } catch (error) {
                reject(error);
            }
        });
    });

    const status = message.get_status();
    const headers: Record<string, string> = {};
    const rawHeaders: [string, string][] = [];
    const responseHeaders = message.get_response_headers();
    if (responseHeaders !== null) {
        responseHeaders.foreach((name: string, value: string) => {
            rawHeaders.push([name, value]);
            headers[name.toLowerCase()] = value;
        });
    }
    return { status, headers, rawHeaders, body: bytes };
}

/** A body that is read piece by piece, for a file too large for memory. */
export interface HttpStream {
    readonly status: number;
    /** The headers the server answered with, in lower case. */
    readonly headers: Readonly<Record<string, string>>;
    /** The next bytes, or `undefined` at the end. */
    read(): Promise<Uint8Array | undefined>;
    /** Ends the transfer; safe to call twice. */
    close(): void;
}

const STREAM_CHUNK = 256 * 1024;

const networkError = (url: string, error: unknown): HttpError =>
    new HttpError(url, 0, (error as { message?: string } | null)?.message ?? String(error));

/**
 * Opens a GET whose body is streamed. A redirect is an answer here, never
 * followed: the caller has to look at its target. The bytes are the ones on
 * the server; a content encoding is not undone, or a resumed file would not fit.
 */
export async function httpStream(
    url: string,
    headers: Readonly<Record<string, string>> = {},
): Promise<HttpStream> {
    const message = Soup.Message.new('GET', url);
    if (message === null) throw new HttpError(url, 0, `the URL ${url} has no host`);
    message.add_flags(Soup.MessageFlags.NO_REDIRECT);
    message.disable_feature(Soup.ContentDecoder.$gtype);
    for (const [name, value] of Object.entries(headers)) message.request_headers.replace(name, value);
    const cancellable = new Gio.Cancellable();
    const input = await new Promise<Gio.InputStream>((resolve, reject) => {
        httpSession().send_async(message, GLib.PRIORITY_DEFAULT, cancellable, (_source, result) => {
            try {
                resolve(httpSession().send_finish(result));
            } catch (error) {
                reject(networkError(url, error));
            }
        });
    });
    const answered: Record<string, string> = {};
    message.get_response_headers()?.foreach((name: string, value: string) => {
        answered[name.toLowerCase()] = value;
    });
    return {
        status: message.get_status(),
        headers: answered,
        read: () =>
            new Promise((resolve, reject) => {
                input.read_bytes_async(
                    STREAM_CHUNK,
                    GLib.PRIORITY_DEFAULT,
                    cancellable,
                    (_source, result) => {
                        try {
                            const bytes = input.read_bytes_finish(result).toArray();
                            resolve(bytes.length === 0 ? undefined : bytes);
                        } catch (error) {
                            reject(networkError(url, error));
                        }
                    },
                );
            }),
        close: () => {
            cancellable.cancel();
            try {
                input.close(null);
            } catch {
                // The transfer is over either way.
            }
        },
    };
}
