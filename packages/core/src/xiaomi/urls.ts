// URLs: encoding parameters and resolving a redirect, the way urllib does.
//
// WHY OWN CODE. The account login is a chain of redirects whose targets
// are relative paths, and every request puts its parameters into the
// query string. GJS has `GLib.Uri` but that is a gi import, and this
// package must stay web-only; the browser's `URL` exists but GJS's
// handling of `+` in a query is the one Python's `urlencode` differs on.
// Both helpers are small and fully testable.

/**
 * Encodes one value the way Python's `quote_plus` does.
 *
 * `encodeURIComponent` leaves `!'()*` alone; Python escapes them. The
 * difference matters because the signature is computed over the encoded
 * form, byte for byte.
 */
export function quotePlus(text: string): string {
    return encodeURIComponent(text)
        .replace(
            /[!'()*]/g,
            (character) => `%${(character.codePointAt(0) as number).toString(16).toUpperCase()}`,
        )
        .replace(/%20/g, '+');
}

/** Encodes parameters as a query string, in the object's order, like `urlencode`. */
export function encodeParams(params: Record<string, string>): string {
    return Object.entries(params)
        .map(([name, value]) => `${quotePlus(name)}=${quotePlus(value)}`)
        .join('&');
}

/** Appends parameters to a URL (`&` when it already has a `?`). */
export function withParams(url: string, params: Record<string, string> | undefined): string {
    if (params === undefined || Object.keys(params).length === 0) return url;
    return `${url}${url.includes('?') ? '&' : '?'}${encodeParams(params)}`;
}

/**
 * Resolves a redirect target against the URL it came from.
 *
 * The rules of RFC 3986, section 5.2, restricted to what the servers send:
 * an absolute URL, a scheme-relative `//host/...`, an absolute path, or a
 * relative one.
 */
export function resolveUrl(base: string, location: string): string {
    const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(base);
    if (match === null) return location;
    const [, scheme, authority, path = '', query = ''] = match;
    if (/^[a-z][a-z0-9+.-]*:/i.test(location)) return location;
    if (location.startsWith('//')) return `${scheme}:${location}`;
    if (location.startsWith('/')) return `${scheme}://${authority}${location}`;
    if (location.startsWith('?')) return `${scheme}://${authority}${path}${location}`;
    if (location.startsWith('#')) return `${scheme}://${authority}${path}${query}${location}`;
    const directory = path.slice(0, path.lastIndexOf('/') + 1) || '/';
    return `${scheme}://${authority}${directory}${location}`;
}

/** The host of a URL, for an error message that must not carry the URL itself. */
export function urlHost(url: string): string {
    const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(url);
    return match?.[1] ?? '';
}

/** The query parameters of a URL: the first value of each name, decoded. */
export function queryParams(url: string): Record<string, string> {
    const query = url.split('#')[0]?.split('?')[1] ?? '';
    const out: Record<string, string> = {};
    for (const part of query.split('&')) {
        if (part === '') continue;
        const equals = part.indexOf('=');
        const name = decodeForm(equals < 0 ? part : part.slice(0, equals));
        const value = equals < 0 ? '' : decodeForm(part.slice(equals + 1));
        if (!(name in out)) out[name] = value;
    }
    return out;
}

function decodeForm(text: string): string {
    try {
        return decodeURIComponent(text.replace(/\+/g, ' '));
    } catch {
        return text;
    }
}
