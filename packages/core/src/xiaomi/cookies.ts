// A cookie jar, the one thing the Xiaomi login needs from a browser.
//
// WHY IT EXISTS. The login is a chain of redirects that carries its state
// in cookies (`passToken`, `serviceToken`, `ick`, `identity_session`). The
// host layer follows the chain and this jar remembers what each hop set,
// so the next hop sends exactly the cookies of its own host. GJS has no
// cookie jar of its own, and the protocol code has to run in a browser
// too, so the jar is plain data and plain matching here in core.
//
// The same rules as a browser: a cookie belongs to a domain (a leading
// dot means the subdomains too) and a path, a `secure` cookie only travels
// over HTTPS, and an expired one is dropped.

/** One cookie, as the jar stores it. */
export interface Cookie {
    readonly name: string;
    readonly value: string;
    readonly domain: string;
    readonly path: string;
    readonly secure: boolean;
    readonly expires: number | null;
}

/**
 * The cookies of one HTTP conversation.
 *
 * It is plain data: `setCookie` feeds it the `Set-Cookie` headers of an
 * answer, `header` gives the `Cookie` header of the next request, and
 * `export`/`import` move it through the short-lived pending file.
 */
export class CookieJar {
    private cookies: Cookie[] = [];

    /** Stores a `Set-Cookie` header that came from `url`. */
    setCookie(header: string, url: string): void {
        const [pair, ...attributes] = header.split(';').map((part) => part.trim());
        if (pair === undefined) return;
        const equals = pair.indexOf('=');
        if (equals <= 0) return;
        const name = pair.slice(0, equals).trim();
        const value = pair.slice(equals + 1).trim();
        if (name === '') return;

        const host = urlHost(url);
        const isHttps = url.startsWith('https://');
        let domain = host;
        let path = defaultPath(url);
        let secure = false;
        let expires: number | null = null;
        for (const attribute of attributes) {
            const [rawName, ...rest] = attribute.split('=');
            const attributeName = (rawName ?? '').trim().toLowerCase();
            const attributeValue = rest.join('=').trim();
            if (attributeName === 'domain' && attributeValue !== '') {
                domain = attributeValue.replace(/^\./, '').toLowerCase();
            } else if (attributeName === 'path' && attributeValue.startsWith('/')) {
                path = attributeValue;
            } else if (attributeName === 'secure') {
                secure = true;
            } else if (attributeName === 'max-age' && /^-?\d+$/.test(attributeValue)) {
                expires = Date.now() / 1000 + Number.parseInt(attributeValue, 10);
            } else if (attributeName === 'expires' && expires === null) {
                const parsed = Date.parse(attributeValue);
                if (!Number.isNaN(parsed)) expires = parsed / 1000;
            }
        }
        if (secure && !isHttps) return;
        this.remove(name, domain, path);
        this.cookies.push({ name, value, domain, path, secure, expires });
    }

    /** The `Cookie` header for a request to `url`, or `''`. */
    header(url: string): string {
        const host = urlHost(url);
        const path = urlPathOf(url);
        const secureRequest = url.startsWith('https://');
        this.dropExpired();
        return this.cookies
            .filter(
                (cookie) =>
                    domainMatches(host, cookie.domain) &&
                    pathMatches(path, cookie.path) &&
                    (!cookie.secure || secureRequest),
            )
            .map((cookie) => `${cookie.name}=${cookie.value}`)
            .join('; ');
    }

    /** Every cookie as name -> value (the last one of a name wins). */
    asRecord(): Record<string, string> {
        this.dropExpired();
        const record: Record<string, string> = {};
        for (const cookie of this.cookies) record[cookie.name] = cookie.value;
        return record;
    }

    /** Forgets the cookies whose time is over. */
    private dropExpired(): void {
        const now = Date.now() / 1000;
        this.cookies = this.cookies.filter((cookie) => cookie.expires === null || cookie.expires > now);
    }

    /** The jar as plain data, for the short-lived pending file. */
    export(): Cookie[] {
        return this.cookies.map((cookie) => ({ ...cookie }));
    }

    /** Loads cookies that `export` wrote. */
    import(cookies: readonly Partial<Cookie>[]): void {
        for (const cookie of cookies) {
            if (typeof cookie.name !== 'string' || typeof cookie.value !== 'string') continue;
            this.cookies.push({
                name: cookie.name,
                value: cookie.value,
                domain: typeof cookie.domain === 'string' ? cookie.domain : '',
                path: typeof cookie.path === 'string' ? cookie.path : '/',
                secure: cookie.secure === true,
                expires: typeof cookie.expires === 'number' ? cookie.expires : null,
            });
        }
    }

    private remove(name: string, domain: string, path: string): void {
        this.cookies = this.cookies.filter(
            (cookie) => !(cookie.name === name && cookie.domain === domain && cookie.path === path),
        );
    }
}

/** The host of a URL. */
function urlHost(url: string): string {
    const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(url);
    return (match?.[1] ?? '').toLowerCase();
}

/** The path of a URL, `/` when it has none. */
function urlPathOf(url: string): string {
    const withoutHost = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '');
    const path = withoutHost.split(/[?#]/, 1)[0] ?? '';
    return path === '' ? '/' : path;
}

/** The default cookie path of a URL: the directory of its path. */
function defaultPath(url: string): string {
    const path = urlPathOf(url);
    const slash = path.lastIndexOf('/');
    return slash <= 0 ? '/' : path.slice(0, slash);
}

function domainMatches(host: string, domain: string): boolean {
    return host === domain || host.endsWith(`.${domain}`);
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
    if (requestPath === cookiePath) return true;
    if (!requestPath.startsWith(cookiePath)) return false;
    return cookiePath.endsWith('/') || requestPath.charAt(cookiePath.length) === '/';
}
