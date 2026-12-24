// What the bench needs to know about one system.

import type { InstallStep, PhoneFacts, PhoneModel, PinnedKey, Release, SystemInfo } from './types.js';

/** One published index. The host fetches it and checks the signature before a provider reads it. */
export interface IndexSource {
    readonly url: string;
    /** The document is clear-signed with this pinned key; the provider gets the text inside. */
    readonly clearsigned?: PinnedKey;
    /** A 404 means "nothing for this phone" and is no failure. */
    readonly optional?: boolean;
}

/** The fetched indexes by URL. An optional one that was not there is missing. */
export type IndexBodies = ReadonlyMap<string, string>;

export interface SystemProvider {
    readonly info: SystemInfo;
    /** The phones the system names itself. Pure: from the tables of this package. */
    supports(model: PhoneModel): boolean;
    /** Whether the bench runs the install on this phone, or only leads to the project's own way. */
    support(model: PhoneModel): 'automatic' | 'guided';
    /** The page for this phone. */
    url(model: PhoneModel): string;
    notes(model: PhoneModel): readonly string[];
    /** What to fetch for this phone; empty for a guided one. */
    sources(model: PhoneModel): readonly IndexSource[];
    /** The releases in the fetched indexes, the best choice first. */
    releases(model: PhoneModel, bodies: IndexBodies): readonly Release[];
    /** The install of one release. `facts` may change it, e.g. for the active slot. */
    steps(model: PhoneModel, release: Release, facts: PhoneFacts): readonly InstallStep[];
    /** Words of warning for this phone, before the general ones. */
    warnings?(model: PhoneModel, release: Release, facts: PhoneFacts): readonly string[];
}
