// What the page "Shared folders" says about a choice, without a widget.

import {
    PartitionChangeFailed,
    SHARED_FOLDERS,
    _,
    fmt,
    noSharedPartition,
    partitionSizeText,
    untriedProblem,
} from '@phone-bench/core';
import type { PartitionChangePlan, PhoneModel, SharedFolder } from '@phone-bench/core';

import type {
    PackageEvent,
    PartitionWayBack,
    SharedFoldersState,
    SharedPartitionState,
    SystemsBackend,
} from './systems-api.js';
import { errorText, sentence } from './text.js';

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

/** What the page shows about the phone. */
export type SharedView =
    /** The table is half written. Nothing else counts then. */
    | { readonly kind: 'broken'; readonly back: PartitionWayBack }
    /** A change failed before, and the phone does not say how it is now. */
    | { readonly kind: 'unread'; readonly error: unknown }
    /** The switches; without `before` the present choice is unknown. */
    | { readonly kind: 'folders'; readonly before?: SharedFoldersState; readonly error?: unknown }
    /** `rest`: Linux does not fill its partition. */
    | { readonly kind: 'room'; readonly space: SharedPartitionState; readonly rest: boolean }
    /** No partition, and none to make. */
    | { readonly kind: 'none'; readonly problems: readonly string[] };

type Reads = Pick<
    SystemsBackend,
    'brokenPartition' | 'sharedFolders' | 'sharedPartition' | 'partitionWayBack'
>;

/**
 * Reads the phone, one question after the other: each takes the lease of the phone and may restart its adb. A broken
 * table comes first, because the phone answers the other questions from the table it read at its start. `failed`:
 * a change of this phone did not finish.
 */
export async function readShared(
    backend: Reads,
    codename: string,
    port: string,
    failed: boolean,
): Promise<SharedView> {
    try {
        const back = await backend.brokenPartition(codename, port);
        if (back !== undefined) return { kind: 'broken', back };
    } catch (error) {
        // Without a failed change the next question gets the same error, and shows it.
        if (failed) return { kind: 'unread', error };
    }
    let before: SharedFoldersState;
    try {
        before = await backend.sharedFolders(port);
    } catch (error) {
        return failed ? { kind: 'unread', error } : { kind: 'folders', error };
    }
    if (before.partition) return { kind: 'folders', before };
    // Android could not show the folders, so the partition would only take room from Linux.
    const others = otherProblems(before);
    if (others.length > 0) return { kind: 'none', problems: others };
    let space: SharedPartitionState;
    try {
        space = await backend.sharedPartition(port);
    } catch (error) {
        return failed ? { kind: 'unread', error } : { kind: 'none', problems: [errorText(error)] };
    }
    if (space.room === undefined) return { kind: 'none', problems: space.problems };
    const rest = await backend.partitionWayBack(codename, port).then(
        () => true,
        // The usual case: there is nothing to take back.
        () => false,
    );
    return { kind: 'room', space, rest };
}

/** An error of the bench without the names of its commands. */
export function pageError(error: unknown): string {
    if (error instanceof PartitionChangeFailed) {
        const texts = [sentence(error.reason), stateText(error)];
        // What the person must not do now comes before the reason.
        return (isTableBroken(error) ? texts.reverse() : texts).join('\n\n');
    }
    const text = errorText(error);
    return text === noSharedPartition() ? _('This phone has no shared partition.') : sentence(text);
}

function stateText({ state, saved }: PartitionChangeFailed): string {
    switch (state) {
        case 'untouched':
            return _('The partition table is as it was, and Linux still has its whole partition.');
        case 'smaller':
            return _(
                'The partition table is as it was. The file system of Linux may be smaller already: try again, or give Linux the rest back.',
            );
        case 'not-ready':
            return _(
                'The new partition table is on the phone, but the shared partition is not ready. Take it away, then make it again.',
            );
        case 'not-grown':
            return _(
                'The partition table is right, but Linux does not use all of its room yet. It can get the rest back.',
            );
        case 'broken':
            return [
                _(
                    'Leave it on and on the cable. Its partition table may be half written, and then it would not start again. The bench can repair the table now.',
                ),
                ...(saved === undefined
                    ? []
                    : [fmt(_('The old and the new partition table are saved in {path}'), { path: saved })]),
            ].join('\n\n');
    }
}

/** Whether the phone must not restart now. */
export const isTableBroken = (error: unknown): boolean =>
    error instanceof PartitionChangeFailed && error.state === 'broken';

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
