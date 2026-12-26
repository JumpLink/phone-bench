// What the page "Shared folders" says about a choice, without a widget.

import {
    SHARED_FOLDERS,
    _,
    fmt,
    noSharedPartition,
    partitionSizeText,
    untriedProblem,
} from '@phone-bench/core';
import type { PartitionChangePlan, PhoneModel, SharedFolder } from '@phone-bench/core';

import type { PackageEvent, SharedFoldersState, SharedPartitionState } from './systems-api.js';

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

const GIB = 2 ** 30;

/** What stands in the way beside the missing partition: with it alone Android would still show nothing. */
export const otherProblems = ({ problems }: SharedFoldersState): readonly string[] =>
    problems.filter((problem) => problem !== noSharedPartition());

/** The largest size to choose, in whole GiB. */
export const largestGib = ({ room }: SharedPartitionState): number =>
    Math.floor((room?.largestShared ?? 0) / GIB);

export const gibToBytes = (gib: number): number => gib * GIB;

/** What stays for Linux with this choice. */
export function linuxLine(room: NonNullable<SharedPartitionState['room']>, gib: number): string {
    return fmt(_('Linux keeps {size} and uses {used} of it.'), {
        size: partitionSizeText(room.bytes - gibToBytes(gib)),
        used: partitionSizeText(room.used),
    });
}

/** Why the partition cannot be made yet, or undefined when it can. There is no size the bench would suggest. */
export function roomProblem(model: PhoneModel, state: SharedPartitionState, gib: number): string | undefined {
    const untried = untriedProblem(model);
    if (untried !== undefined) return untried;
    if (largestGib(state) === 0) {
        return _('Linux has no room to give: it has to keep what it uses and some free space.');
    }
    return gib === 0 ? _('Choose how much room the shared folders get.') : undefined;
}

type Kind = PackageEvent['kind'];
const REOPEN: readonly Kind[] = ['bootloader', 'open', 'run'];
const STEPS: Readonly<Record<PartitionChangePlan['change'], readonly Kind[]>> = {
    make: [...REOPEN, 'resize', 'table', ...REOPEN, 'format', 'restart'],
    undo: [...REOPEN, 'table', ...REOPEN, 'resize', 'restart'],
};

/**
 * Follows a change of the partition: each call takes the next event and says how far the change is, from 0 to 1.
 * Steps that a phone does not need are passed over, and it never goes back.
 */
export function changeProgress(change: PartitionChangePlan['change']): (kind: Kind) => number {
    const steps = STEPS[change];
    let done = 0;
    return (kind) => {
        const at = steps.indexOf(kind, done);
        if (at >= 0) done = at + 1;
        // The step that runs now is not done yet.
        return Math.max(0, done - 1) / steps.length;
    };
}

/** What happens on the phone now. */
export function eventText(kind: Kind): string {
    switch (kind) {
        case 'bootloader':
            return _('The phone restarts into its bootloader.');
        case 'open':
            return _('The phone starts its recovery from memory.');
        case 'restart':
            return _('The phone restarts.');
        case 'resize':
            return _('The file system of Linux changes its size. With many files this takes long.');
        case 'table':
            return _('The bench writes the partition table and reads it back.');
        case 'format':
            return _('The shared folders get their file system.');
        default:
            return _('The bench writes to the phone. Leave it on the cable.');
    }
}

/** The same for a change of the partition, where `run` is the look at Linux before anything is written. */
export const partitionEventText = (kind: Kind): string =>
    kind === 'run' ? _('The bench looks at Linux and its partition.') : eventText(kind);
