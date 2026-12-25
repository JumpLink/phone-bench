// Downloads files and checks them before anybody may use them.
//
// THE CACHE. A checked file lies in `files/` under its SHA-256, and is hashed
// again each time it is used. A download in progress lies in `parts/` and goes
// on where it stopped. A run takes a part over by renaming it: two runs never
// write into one file, so the hash made while writing is the one of the file.
// The hash decides in the end: a server file that changed
// in between gives a wrong one, and the download starts over once.

import GLib from 'gi://GLib';
import {
    existsSync,
    linkSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    renameSync,
    statSync,
    utimesSync,
} from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

import { InstallError, _, fmt } from '@phone-bench/core';
import type { ImageFile } from '@phone-bench/core';

import { HttpError, MAX_BODY_BYTES } from '../http.js';
import type { HttpStream } from '../http.js';
import { pidAlive } from '../jobs.js';
import { removeFile, writePrivate } from '../private-files.js';
import type { InstallEvent } from './api.js';
import { Sha256, hashInto, openForWriting, sha256Text } from './files.js';
import { messageOf } from './seams.js';
import type { SystemsContext } from './seams.js';
import { requireSignature } from './signatures.js';

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 8;
/** How often a broken transfer is picked up again, when it made progress or not. */
const ATTEMPTS = 5;
const RETRY_MS = 2_000;
/** Between two progress events. */
const PROGRESS_MS = 200;
const PART_AGE_MS = 7 * 24 * 60 * 60_000;
/** Room that stays free on the disk. */
export const SPARE_BYTES = 200 * 1024 * 1024;

export interface DownloadHooks {
    readonly onEvent: (event: InstallEvent) => void;
    /** Throws when the person cancelled. */
    readonly checkCancelled: () => void;
}

const failed = (url: string, error: string): InstallError =>
    new InstallError(fmt(_('download of {url} failed: {error}'), { url, error }));

/** Opens a URL over https. Every redirect has to stay on https. */
export async function openHttps(
    context: SystemsContext,
    url: string,
    headers: Readonly<Record<string, string>> = {},
): Promise<HttpStream> {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        if (!current.toLowerCase().startsWith('https://')) {
            throw failed(url, fmt(_('{target} is not https'), { target: current }));
        }
        const response = await context.http(current, { 'User-Agent': 'phone-bench', ...headers });
        if (!REDIRECTS.has(response.status)) return response;
        response.close();
        const { location } = response.headers;
        if (location === undefined) throw failed(url, `HTTP ${response.status}`);
        current = GLib.Uri.resolve_relative(current, location, GLib.UriFlags.NONE);
    }
    throw failed(url, _('too many redirects'));
}

/** A small document in memory. A missing one is `undefined`; any other bad answer throws. */
export async function fetchDocument(context: SystemsContext, url: string): Promise<Uint8Array | undefined> {
    const response = await openHttps(context, url);
    try {
        if (response.status === 404) return undefined;
        if (response.status !== 200) throw failed(url, `HTTP ${response.status}`);
        const parts: Uint8Array[] = [];
        let size = 0;
        for (let part = await response.read(); part !== undefined; part = await response.read()) {
            size += part.length;
            if (size > MAX_BODY_BYTES) throw failed(url, _('the document is too large'));
            parts.push(part);
        }
        const body = new Uint8Array(size);
        let offset = 0;
        for (const part of parts) {
            body.set(part, offset);
            offset += part.length;
        }
        return body;
    } finally {
        response.close();
    }
}

async function requireDocument(context: SystemsContext, url: string): Promise<Uint8Array> {
    const body = await fetchDocument(context, url);
    if (body === undefined) throw failed(url, 'HTTP 404');
    return body;
}

/** The hash a checksum file gives one file: `hash  name`, `SHA256 (name) = hash`, or a lone hash. */
export function checksumFor(text: string, names: readonly string[]): string | undefined {
    const found = new Set<string>();
    const rows = text.split(/\r?\n/).filter((row) => row.trim() !== '');
    for (const row of rows) {
        const plain = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/i.exec(row);
        const tagged = /^SHA256 \((.+)\) = ([0-9a-f]{64})\s*$/i.exec(row);
        const name = plain?.[2] ?? tagged?.[1];
        const hash = plain?.[1] ?? tagged?.[2];
        if (name === undefined || hash === undefined) continue;
        if (names.includes(name) || names.includes(name.split('/').at(-1) as string)) {
            found.add(hash.toLowerCase());
        }
    }
    const [only] = rows;
    if (found.size === 0 && rows.length === 1 && /^\s*[0-9a-f]{64}\s*$/i.test(only as string)) {
        return (only as string).trim().toLowerCase();
    }
    // Two different hashes for one name leave the choice to nobody.
    return found.size === 1 ? [...found][0] : undefined;
}

/** What vouches for a file: its hash, or the signature the finished file must fit. */
interface Voucher {
    readonly sha256?: string;
    readonly signature?: Uint8Array;
}

async function voucherOf(context: SystemsContext, file: ImageFile, directory: string): Promise<Voucher> {
    const { check } = file;
    if (check.kind === 'sha256') return { sha256: check.sha256 };
    if (check.kind === 'signature') {
        return { signature: await requireDocument(context, check.signature.url) };
    }
    const sums = await requireDocument(context, check.url);
    if (check.signature !== undefined) {
        const path = join(directory, 'sums');
        writePrivate(path, sums);
        const signature = await requireDocument(context, check.signature.url);
        await requireSignature(context, check.signature, signature, path, check.url);
        removeFile(path);
    }
    const urlName = decodeURIComponent(new URL(file.url).pathname.split('/').at(-1) ?? '');
    const sha256 = checksumFor(new TextDecoder().decode(sums), [file.name, urlName]);
    if (sha256 === undefined) {
        throw new InstallError(
            fmt(_('{url} has no checksum for {file}'), { url: check.url, file: file.name }),
        );
    }
    return { sha256 };
}

const sizeOf = (path: string): number => (existsSync(path) ? statSync(path).size : 0);

const noSpace = (needed: number, free: number): InstallError =>
    new InstallError(
        fmt(_('not enough free disk space: {needed} are needed, {free} are free'), {
            needed: GLib.format_size(needed),
            free: GLib.format_size(free),
        }),
    );

export function requireSpace(context: SystemsContext, bytes: number): void {
    const free = context.freeBytes(context.cacheRoot);
    if (bytes > 0 && free < bytes + SPARE_BYTES) throw noSpace(bytes + SPARE_BYTES, free);
}

export class DownloadCache {
    private readonly files: string;
    private readonly parts: string;
    /** The parts this run took over: their key and their own name. */
    private readonly claimed = new Map<string, string>();

    constructor(
        private readonly context: SystemsContext,
        private readonly hooks: DownloadHooks,
    ) {
        this.files = join(context.cacheRoot, 'files');
        this.parts = join(context.cacheRoot, 'parts');
        for (const path of [this.files, this.parts]) mkdirSync(path, { recursive: true, mode: 0o700 });
    }

    /**
     * Downloads what is missing, checks every file and links it into `directory`.
     * The answer has the path of each role. A link keeps the file when another
     * run clears the cache.
     */
    async fetchAll(files: readonly ImageFile[], directory: string): Promise<Map<string, string>> {
        const vouchers: Voucher[] = [];
        for (const file of files) {
            this.hooks.checkCancelled();
            vouchers.push(await voucherOf(this.context, file, directory));
        }
        try {
            return await this.fetchVouched(files, vouchers, directory);
        } finally {
            // What is not finished waits for the next run.
            for (const [key, path] of this.claimed) {
                if (existsSync(path)) renameSync(path, join(this.parts, key));
            }
            this.claimed.clear();
        }
    }

    /** The part file of a download, taken from an earlier run when there is one. */
    private claim(file: ImageFile, voucher: Voucher): string {
        const key = sha256Text(`${file.url}\n${voucher.sha256 ?? ''}`);
        const mine = this.claimed.get(key);
        if (mine !== undefined) return mine;
        const own = join(this.parts, `${key}.${process.pid}.${GLib.uuid_string_random()}`);
        const left = readdirSync(this.parts).find((name) => {
            const [of, pid] = name.split('.');
            return of === key && (pid === undefined || !pidAlive(Number(pid)));
        });
        try {
            if (left !== undefined) renameSync(join(this.parts, left), own);
        } catch {
            // Another run was faster; this one starts from the beginning.
        }
        this.claimed.set(key, own);
        return own;
    }

    private async fetchVouched(
        files: readonly ImageFile[],
        vouchers: readonly Voucher[],
        directory: string,
    ): Promise<Map<string, string>> {
        const missing = new Map<string, number>();
        let unpacked = 0;
        files.forEach((file, index) => {
            const voucher = vouchers[index] as Voucher;
            // An image is at least as large as its xz or zstd file; `unpack.ts` checks the real size.
            if (file.unpack?.kind === 'xz' || file.unpack?.kind === 'zstd') unpacked += file.size ?? 0;
            if (file.unpack?.kind === 'tar.gz') unpacked += file.unpack.bytes;
            if (voucher.sha256 !== undefined && existsSync(join(this.files, voucher.sha256))) return;
            missing.set(file.url, Math.max(0, (file.size ?? 0) - sizeOf(this.claim(file, voucher))));
        });
        const download = [...missing.values()].reduce((sum, size) => sum + size, 0);
        this.prune(new Set(vouchers.flatMap(({ sha256 }) => sha256 ?? [])), download);
        requireSpace(this.context, download + unpacked);

        const paths = new Map<string, string>();
        // Members of one archive share a URL: one download, one hash.
        const done = new Map<string, string>();
        for (const [index, file] of files.entries()) {
            const voucher = vouchers[index] as Voucher;
            const key = JSON.stringify([file.url, file.check]);
            let path = done.get(key);
            if (path === undefined) {
                path = join(directory, `${index}-${file.name}`);
                linkSync(await this.fetchOne(file, voucher, this.claim(file, voucher)), path);
                done.set(key, path);
            }
            paths.set(file.role, path);
        }
        return paths;
    }

    private async fetchOne(file: ImageFile, voucher: Voucher, part: string): Promise<string> {
        const cached = await this.cached(file, voucher);
        if (cached !== undefined) return cached;
        for (let fresh = false; ; fresh = true) {
            const resumed = sizeOf(part) > 0;
            const hash = await this.transfer(file, part);
            this.hooks.onEvent({ kind: 'verify', file: file.name });
            try {
                if (voucher.sha256 !== undefined && voucher.sha256 !== hash) {
                    throw new InstallError(
                        fmt(_('the checksum of {file} is wrong; the file is not used'), { file: file.name }),
                    );
                }
                await this.requireSigned(file, voucher, part);
            } catch (error) {
                removeFile(part);
                if (resumed && !fresh) continue;
                throw error;
            }
            const path = join(this.files, hash);
            renameSync(part, path);
            if (voucher.signature !== undefined) writePrivate(this.signedPath(file, voucher), hash);
            return path;
        }
    }

    private async requireSigned(file: ImageFile, voucher: Voucher, path: string): Promise<void> {
        if (file.check.kind !== 'signature' || voucher.signature === undefined) return;
        await requireSignature(this.context, file.check.signature, voucher.signature, path, file.name);
    }

    /** Where the hash of a file is noted that only a signature vouches for. */
    private signedPath(file: ImageFile, voucher: Voucher): string {
        const signature = new Sha256().update(voucher.signature as Uint8Array).hex();
        return join(this.context.cacheRoot, 'signed', sha256Text(`${file.url}\n${signature}`));
    }

    private async cached(file: ImageFile, voucher: Voucher): Promise<string | undefined> {
        let hash = voucher.sha256;
        if (voucher.signature !== undefined) {
            const note = this.signedPath(file, voucher);
            hash = existsSync(note) ? readFileSync(note, 'utf8').trim() : undefined;
            if (hash === undefined || !/^[0-9a-f]{64}$/.test(hash)) return undefined;
        }
        const path = join(this.files, hash as string);
        if (!existsSync(path)) return undefined;
        this.hooks.onEvent({ kind: 'verify', file: file.name });
        if ((await hashInto(new Sha256(), path)).hex() !== hash) {
            removeFile(path);
            return undefined;
        }
        await this.requireSigned(file, voucher, path);
        // `prune` removes the file that was not used for the longest time.
        const now = new Date();
        utimesSync(path, now, now);
        return path;
    }

    /** Downloads into the part file, across broken connections, and returns the hash of the whole. */
    private async transfer(file: ImageFile, part: string): Promise<string> {
        for (let attempt = 1; ; attempt += 1) {
            try {
                return await this.transferOnce(file, part);
            } catch (error) {
                // Only the network is tried again; an answer or a cancel stays one.
                if (!(error instanceof HttpError) || attempt === ATTEMPTS) {
                    throw error instanceof HttpError ? failed(file.url, error.message) : error;
                }
                this.hooks.checkCancelled();
                await this.context.clock.sleep(RETRY_MS);
            }
        }
    }

    private async transferOnce(file: ImageFile, part: string): Promise<string> {
        const { hooks, context } = this;
        let received = sizeOf(part);
        const response = await openHttps(
            context,
            file.url,
            received > 0 ? { Range: `bytes=${received}-` } : {},
        );
        try {
            let hash = new Sha256();
            if (
                response.status === 206 &&
                response.headers['content-range']?.startsWith(`bytes ${received}-`)
            ) {
                hash = await hashInto(hash, part);
            } else if (response.status === 200) {
                received = 0;
            } else if (received > 0) {
                // 416: the part is complete or longer than the file. Its hash cannot be trusted; start over.
                removeFile(part);
                throw new HttpError(file.url, response.status, `HTTP ${response.status}`);
            } else {
                throw failed(file.url, `HTTP ${response.status}`);
            }
            const length = Number.parseInt(response.headers['content-length'] ?? '', 10);
            const total = Number.isNaN(length) ? undefined : received + length;
            if (total !== undefined) requireSpace(context, total - received);

            const output = openForWriting(part, received > 0);
            let shown = 0;
            const progress = (): void => {
                shown = context.clock.now();
                hooks.onEvent({
                    kind: 'download',
                    file: file.name,
                    received,
                    ...((total ?? file.size) !== undefined && { total: total ?? file.size }),
                });
            };
            try {
                progress();
                for (let bytes = await response.read(); bytes !== undefined; bytes = await response.read()) {
                    hooks.checkCancelled();
                    try {
                        output.write_all(bytes, null);
                    } catch (error) {
                        throw failed(file.url, messageOf(error));
                    }
                    hash.update(bytes);
                    received += bytes.length;
                    if (context.clock.now() - shown >= PROGRESS_MS) progress();
                }
                progress();
            } finally {
                output.close(null);
            }
            if (total !== undefined && received !== total) {
                throw new HttpError(file.url, 0, _('the transfer ended early'));
            }
            return hash.hex();
        } finally {
            response.close();
        }
    }

    /** Removes old parts, and the files unused for the longest time until the new ones fit the limit. */
    private prune(keep: ReadonlySet<string>, incoming: number): void {
        const entries = (directory: string) =>
            readdirSync(directory).map((name) => {
                const path = join(directory, name);
                const { size, mtimeMs } = statSync(path);
                return { name, path, size, mtimeMs };
            });
        const claimed = new Set(this.claimed.values());
        for (const { path, mtimeMs } of entries(this.parts)) {
            if (!claimed.has(path) && Date.now() - mtimeMs > PART_AGE_MS) removeFile(path);
        }
        const files = entries(this.files).sort((a, b) => a.mtimeMs - b.mtimeMs);
        let total = incoming + files.reduce((sum, { size }) => sum + size, 0);
        for (const { name, path, size } of files) {
            if (total <= this.context.cacheLimitBytes) return;
            if (keep.has(name)) continue;
            removeFile(path);
            total -= size;
        }
    }
}
