// What the page "Shared folders" says about a choice, without a widget.

import { SHARED_FOLDERS, _ } from '@phone-bench/core';
import type { SharedFolder } from '@phone-bench/core';

import type { SharedFoldersState } from './systems-api.js';

/** Whether Android has what it needs, for the row that says so. */
export function androidLine(android: SharedFoldersState['android']): { title: string; subtitle: string } {
    switch (android) {
        case 'current':
            return {
                title: _('Android is ready'),
                subtitle: _('It has the files of the bench for the shared folders.'),
            };
        case 'other':
            return {
                title: _('Android has other files for this'),
                subtitle: _('They work, or are older ones. With the zip below the bench renews them.'),
            };
        case 'none':
            return {
                title: _('Android is not ready yet'),
                subtitle: _('With the zip below the bench adds five small files to its system.'),
            };
        case 'unknown':
            return {
                title: _('The bench cannot see whether Android is ready'),
                subtitle: _('The first time it needs the zip below. Later the choice alone is enough.'),
            };
    }
}

export interface SharedChoice {
    /** What the phone said, undefined when it could not be read. */
    readonly before?: SharedFoldersState | undefined;
    readonly folders: readonly SharedFolder[];
    /** The zip somebody chose. */
    readonly rom?: string | undefined;
}

/** Why there is nothing to do yet, or undefined when the change can start. */
export function choiceProblem({ before, folders, rom }: SharedChoice): string | undefined {
    if (rom !== undefined) return undefined;
    if (before?.android === 'none') {
        return _('Choose the zip of the installed LineageOS: without its files Android shares nothing.');
    }
    const same =
        before !== undefined &&
        SHARED_FOLDERS.every((name) => before.folders.includes(name) === folders.includes(name));
    return same ? _('This is the present choice.') : undefined;
}
