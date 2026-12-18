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
        session.timeout = REQUEST_TIMEOUT_MS;
    }
    return session;
}

/** What a request brought back. */
export interface HttpResponse {
    /** The status code the server answered with. */
    readonly status: number;
    /** The headers the server answered with, in lower case. */
    readonly headers: Record<string, string>;
    /** The body. */
    readonly body: Uint8Array;
}

/** The error a failed request raises. */
export class HttpError extends Error {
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
        httpSession().send_and_read_async(
            message,
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (_source, result) => {
                try {
                    const data = httpSession().send_and_read_finish(result);
                    resolve(new Uint8Array(data.get_data() ?? new Uint8Array(0)));
                } catch (error) {
                    reject(error);
                }
            },
        );
    });

    const status = message.get_status();
    const headers: Record<string, string> = {};
    const responseHeaders = message.get_response_headers();
    if (responseHeaders !== null) {
        responseHeaders.foreach((name: string, value: string) => {
            headers[name.toLowerCase()] = value;
        });
    }
    if (status < 200 || status >= 300) {
        throw new HttpError(url, status, `the server answered ${status} for ${url}`);
    }
    return { status, headers, body: bytes };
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
        throw new HttpError(
            url,
            response.status,
            `the Content-Range ${contentRange} names no total size`,
        );
    }
    const total = Number.parseInt(contentRange.slice(slash + 1).trim(), 10);
    if (!Number.isFinite(total)) {
        throw new HttpError(
            url,
            response.status,
            `the Content-Range ${contentRange} names no total size`,
        );
    }
    return total;
}

/** The bytes of one byte range of a file. */
export async function httpRange(url: string, start: number, end: number): Promise<Uint8Array> {
    const response = await httpGet(url, { start, end });
    return response.body;
}
