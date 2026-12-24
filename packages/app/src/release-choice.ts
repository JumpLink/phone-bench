// The releases of an offer as two choices: which release, then which variant.

import { _, fmt } from '@phone-bench/core';
import type { Release } from '@phone-bench/core';

import { dateText } from './text.js';

export interface ReleaseGroup {
    readonly label: string;
    readonly published: string;
    /** One release for each variant, the best choice first. */
    readonly releases: readonly Release[];
}

/** Keeps the order of the provider: its first release stays the first choice. */
export function releaseGroups(releases: readonly Release[]): ReleaseGroup[] {
    const groups = new Map<string, Release[]>();
    for (const release of releases) {
        const key = JSON.stringify([release.channel, release.version]);
        const group = groups.get(key);
        if (group === undefined) groups.set(key, [release]);
        else group.push(release);
    }
    return [...groups.values()].map((group) => {
        const { version, channel, date } = group[0] as Release;
        return {
            label: fmt(_('{version}, {channel}'), { version, channel }),
            published: fmt(_('Published {date}'), { date: dateText(date) }),
            releases: group,
        };
    });
}

export const variantName = (release: Release): string => release.variant ?? _('Standard');
