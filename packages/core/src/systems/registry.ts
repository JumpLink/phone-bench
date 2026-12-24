// The systems of the bench and what they offer for one phone.

import { evidenceFor } from './evidence.js';
import type { IndexBodies, SystemProvider } from './provider.js';
import type { Offer, PhoneModel, SystemId } from './types.js';

export function findProvider(
    providers: readonly SystemProvider[],
    id: SystemId | string,
): SystemProvider | undefined {
    return providers.find(({ info }) => info.id === id);
}

/** What one system offers. `bodies` holds the indexes the provider asked for. */
export function offerOf(provider: SystemProvider, model: PhoneModel, bodies: IndexBodies): Offer {
    const automatic = provider.support(model) === 'automatic';
    const releases = automatic ? provider.releases(model, bodies) : [];
    return {
        system: provider.info,
        // Without a release there is nothing the bench could write.
        support: releases.length > 0 ? 'automatic' : 'guided',
        releases,
        evidence: evidenceFor(provider.info.id, model.codename),
        notes: provider.notes(model),
        url: provider.url(model),
    };
}

const RANK = { worked: 0, mixed: 1, untested: 2, failed: 3 } as const;

/** Tested ones first, then what the bench can do itself, then by name. */
export function sortOffers(offers: readonly Offer[]): Offer[] {
    const guided = (offer: Offer): number => (offer.support === 'guided' ? 1 : 0);
    return [...offers].sort(
        (a, b) =>
            RANK[a.evidence.kind] - RANK[b.evidence.kind] ||
            guided(a) - guided(b) ||
            a.system.name.localeCompare(b.system.name),
    );
}
