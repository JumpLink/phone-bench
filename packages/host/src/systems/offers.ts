// What the systems publish for one phone, from their indexes.

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { InstallError, _, fmt, offerOf, sortOffers } from '@phone-bench/core';
import type { IndexSource, Offer, PhoneModel, SystemProvider } from '@phone-bench/core';

import { readPrivate, writePrivate } from '../private-files.js';
import type { OfferList } from './api.js';
import { fetchDocument } from './download.js';
import { sha256Text } from './files.js';
import { messageOf } from './seams.js';
import type { SystemsContext } from './seams.js';
import { clearsignedText } from './signatures.js';

const FRESH_MS = 60 * 60_000;

interface CachedIndex {
    /** Wall time: the copy outlives the process. */
    readonly at: number;
    /** `null` for a document that was not there. */
    readonly body: string | null;
}

function readCached(path: string): CachedIndex | undefined {
    if (!existsSync(path)) return undefined;
    try {
        const cached = JSON.parse(readPrivate(path) ?? '') as CachedIndex;
        const age = Date.now() - cached.at;
        return age >= 0 && age < FRESH_MS ? cached : undefined;
    } catch {
        // A damaged copy is no copy.
        return undefined;
    }
}

async function fetchIndex(
    context: SystemsContext,
    { url, optional }: IndexSource,
    refresh: boolean,
): Promise<string | null> {
    const path = join(context.cacheRoot, 'index', `${sha256Text(url)}.json`);
    const cached = refresh ? undefined : readCached(path);
    if (cached !== undefined) return cached.body;
    const bytes = await fetchDocument(context, url);
    const body = bytes === undefined ? null : new TextDecoder().decode(bytes);
    // A list that has to be there is asked for again next time.
    if (body === null && optional !== true) return null;
    writePrivate(path, JSON.stringify({ at: Date.now(), body } satisfies CachedIndex));
    return body;
}

export async function listOffers(
    context: SystemsContext,
    model: PhoneModel,
    refresh = false,
): Promise<OfferList> {
    // Two systems can read the same document.
    const running = new Map<string, Promise<string | null>>();
    const index = (source: IndexSource): Promise<string | null> => {
        const one = running.get(source.url) ?? fetchIndex(context, source, refresh);
        running.set(source.url, one);
        return one;
    };
    const read = async (source: IndexSource): Promise<readonly [string, string] | undefined> => {
        const body = await index(source);
        if (body === null) {
            if (source.optional === true) return undefined;
            throw new InstallError(
                fmt(_('download of {url} failed: {error}'), { url: source.url, error: 'HTTP 404' }),
            );
        }
        // The copy on the disk is the signed one, so it is checked each time.
        const text =
            source.clearsigned === undefined
                ? body
                : await clearsignedText(context, body, source.clearsigned);
        return [source.url, text];
    };
    const offerFrom = async (provider: SystemProvider): Promise<Offer> => {
        const bodies = await Promise.all(provider.sources(model).map(read));
        return offerOf(provider, model, new Map(bodies.filter((entry) => entry !== undefined)));
    };
    const providers = context.providers.filter((provider) => provider.supports(model));
    const results = await Promise.allSettled(providers.map(offerFrom));
    const offers: Offer[] = [];
    const problems: OfferList['problems'][number][] = [];
    results.forEach((result, position) => {
        const { id } = (providers[position] as SystemProvider).info;
        if (result.status === 'fulfilled') offers.push(result.value);
        else problems.push({ system: id, error: messageOf(result.reason) });
    });
    return { offers: sortOffers(offers), problems };
}
