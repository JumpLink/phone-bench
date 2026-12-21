// Where a package from outside apt comes from.
//
// A snapshot records the entry next to the package, so a restore still knows
// it when this map has changed.

import { _, fmt } from '../i18n.js';
import { BackupError, NotFound } from './errors.js';
import type { DebPackage } from './packages.js';

/**
 * One download source.
 *
 * `github-release` needs `repo` and `asset`; its `tag` defaults to `v{version}`,
 * then `{version}`. `url` needs `url`. Both may pin a `sha256`. The texts are
 * templates with `{name}`, `{version}` (without the epoch) and `{arch}`.
 */
export type PackageSource = Readonly<Record<string, unknown>>;
export type PackageSources = Readonly<Record<string, PackageSource>>;

/** Downloads a URL; a missing file is `NotFound`. */
export type FetchBytes = (url: string) => Promise<Uint8Array>;

export const KNOWN_SOURCES: PackageSources = {
    curlew: { type: 'github-release', repo: 'JumpLink/curlew', asset: 'curlew_{version}_{arch}.deb' },
};

const SHA256 = /^[0-9a-fA-F]{64}$/;

/** The source of a package, or `undefined`. A package may be called `constructor`. */
export function sourceOf(sources: PackageSources, name: string): PackageSource | undefined {
    return Object.hasOwn(sources, name) ? sources[name] : undefined;
}

/** The sources map a person wrote, on top of the known sources. */
export function mergeSources(extra: unknown): PackageSources {
    const isObject = (value: unknown): value is Record<string, unknown> =>
        typeof value === 'object' && value !== null && !Array.isArray(value);
    if (!isObject(extra) || !Object.values(extra).every(isObject)) {
        throw new BackupError(_('the sources map is an object of package name -> source object'));
    }
    return { ...KNOWN_SOURCES, ...(extra as PackageSources) };
}

function fill(source: PackageSource, key: string, pkg: DebPackage, fallback?: string): string {
    const template = source[key] ?? fallback;
    if (typeof template !== 'string') {
        throw new BackupError(fmt(_('the source of {name} has no {key}'), { name: pkg.name, key }));
    }
    const fields: Record<string, string> = {
        name: pkg.name,
        version: pkg.version.slice(pkg.version.indexOf(':') + 1),
        arch: pkg.arch,
    };
    return template.replace(/\{(\w*)\}/g, (_whole, field: string) => {
        const value = Object.hasOwn(fields, field) ? fields[field] : undefined;
        if (value === undefined) {
            throw new BackupError(
                fmt(_('the source of {name} uses the unknown field {field}'), { name: pkg.name, field }),
            );
        }
        return value;
    });
}

/** The URLs to try, in order, for a package's deb. */
export function sourceUrls(source: PackageSource, pkg: DebPackage): string[] {
    if (source.type === 'url') return [fill(source, 'url', pkg)];
    if (source.type === 'github-release') {
        if (typeof source.repo !== 'string') fill(source, 'repo', pkg);
        const asset = fill(source, 'asset', pkg);
        const tags = source.tag
            ? [fill(source, 'tag', pkg)]
            : ['v{version}', '{version}'].map((tag) => fill({}, 'tag', pkg, tag));
        return tags.map(
            (tag) => `https://github.com/${String(source.repo)}/releases/download/${tag}/${asset}`,
        );
    }
    throw new BackupError(
        fmt(_('unknown source type {type} for {name}'), { type: String(source.type), name: pkg.name }),
    );
}

/** Reads a text file of the source, or `undefined` when it has none. */
async function fetchText(url: string, fetch: FetchBytes): Promise<string | undefined> {
    try {
        return new TextDecoder().decode(await fetch(url));
    } catch (error) {
        if (error instanceof NotFound) return undefined;
        throw error;
    }
}

/** The checksum a source publishes: `NAME.sha256` next to the file, else `SHA256SUMS` in the same folder. */
export async function publishedSha256(url: string, fetch: FetchBytes): Promise<string | undefined> {
    const slash = url.lastIndexOf('/');
    const name = url.slice(slash + 1);
    const own = (await fetchText(`${url}.sha256`, fetch))?.trim().split(/\s+/)[0];
    if (own !== undefined && SHA256.test(own)) return own.toLowerCase();
    const sums = (await fetchText(`${url.slice(0, slash)}/SHA256SUMS`, fetch)) ?? '';
    for (const line of sums.split('\n')) {
        const [digest, file, ...rest] = line.trim().split(/\s+/);
        if (digest === undefined || file === undefined || rest.length > 0) continue;
        if (file.replace(/^\*+/, '') === name && SHA256.test(digest)) return digest.toLowerCase();
    }
    return undefined;
}

/** A downloaded deb; `verified` only when a SHA-256 is pinned or published. */
export interface DownloadedDeb {
    readonly data: Uint8Array;
    readonly verified: boolean;
}

/** Downloads a package's deb and checks it; a SHA-256 mismatch is an error. */
export async function downloadDeb(
    source: PackageSource,
    pkg: DebPackage,
    fetch: FetchBytes,
    sha256: (data: Uint8Array) => string,
): Promise<DownloadedDeb> {
    let missing = '';
    for (const url of sourceUrls(source, pkg)) {
        let data: Uint8Array;
        try {
            data = await fetch(url);
        } catch (error) {
            if (!(error instanceof NotFound)) throw error;
            missing = url;
            continue;
        }
        const expected = source.sha256 ? String(source.sha256) : await publishedSha256(url, fetch);
        if (expected === undefined) return { data, verified: false };
        const actual = sha256(data);
        if (actual !== expected.toLowerCase()) {
            throw new BackupError(
                fmt(_('{name}: SHA-256 mismatch, expected {expected}, got {actual}'), {
                    name: pkg.name,
                    expected,
                    actual,
                }),
            );
        }
        return { data, verified: true };
    }
    throw new BackupError(fmt(_('{name}: not found at {url}'), { name: pkg.name, url: missing }));
}
