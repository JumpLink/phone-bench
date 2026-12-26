// The folders two systems of one phone share: the choice, what a phone needs for it, and what a person agrees to.
//
// They lie on an ext4 partition of the phone with the name `shared`. Its file `shared-folders` names them, one per
// line, and both systems read only that file at their start.

import { UsageError } from '../errors.js';
import { _, fmt } from '../i18n.js';
import type { PhoneModel } from './types.js';

/** In the order of the file. */
export const SHARED_FOLDERS = ['pictures', 'videos', 'music', 'downloads', 'documents'] as const;
export type SharedFolder = (typeof SHARED_FOLDERS)[number];

/** Without the documents: the partition is not encrypted. */
export const DEFAULT_SHARED_FOLDERS: readonly SharedFolder[] = SHARED_FOLDERS.filter(
    (name) => name !== 'documents',
);

const isFolder = (name: string): name is SharedFolder => (SHARED_FOLDERS as readonly string[]).includes(name);

const inOrder = (names: Iterable<string>): SharedFolder[] => {
    const wanted = new Set(names);
    return SHARED_FOLDERS.filter((name) => wanted.has(name));
};

/** The choice of a person: names with commas between them, or `none`. */
export function chosenFolders(given: string): SharedFolder[] {
    const names = given
        .split(',')
        .map((name) => name.trim().toLowerCase())
        .filter((name) => name !== '');
    if (names.length === 1 && names[0] === 'none') return [];
    const unknown = names.find((name) => !isFolder(name));
    if (names.length === 0 || unknown !== undefined) {
        throw new UsageError(
            fmt(_('name folders out of {names}, with commas between them, or none'), {
                names: SHARED_FOLDERS.join(', '),
            }),
        );
    }
    return inOrder(names);
}

/** The names in the file of the partition that the bench knows. */
export const readFolderList = (text: string): SharedFolder[] => inOrder(text.split(/\r?\n/));

export const folderList = (folders: readonly SharedFolder[]): string =>
    inOrder(folders)
        .map((name) => `${name}\n`)
        .join('');

export function folderName(folder: SharedFolder): string {
    switch (folder) {
        case 'pictures':
            return _('Pictures, with those of the camera');
        case 'videos':
            return _('Videos');
        case 'music':
            return _('Music');
        case 'downloads':
            return _('Downloads');
        case 'documents':
            return _('Documents');
    }
}

export const folderNames = (folders: readonly SharedFolder[]): string => folders.map(folderName).join('; ');

/** What the phone itself says about sharing. */
export interface SharingFacts {
    readonly partition: boolean;
    /** Its kernel has `sdcardfs`. */
    readonly view: boolean;
    /** The flags of `vbmeta`; undefined when it has none that can be read. */
    readonly vbmetaFlags?: number;
}

/** AOSP, `external/avb/libavb/avb_vbmeta_image.h`: no hash trees and no verification. */
const VERIFICATION_OFF = 3;
const FLAGS_AT = 120;
export const VBMETA_HEAD = FLAGS_AT + 4;

/** The flags in the first bytes of a `vbmeta` partition, given as hex digits. */
export function vbmetaFlags(hex: string): number | undefined {
    const digits = hex.replace(/\s/g, '');
    // "AVB0" in front.
    if (!/^41564230[0-9a-f]*$/i.test(digits) || digits.length < VBMETA_HEAD * 2) return undefined;
    return Number.parseInt(digits.slice(FLAGS_AT * 2, VBMETA_HEAD * 2), 16);
}

/** What is in the way, for a person. */
export function sharingProblems({ partition, view, vbmetaFlags: flags }: SharingFacts): string[] {
    return [
        ...(partition
            ? []
            : [
                  _(
                      'The phone has no partition with the name "shared". system-shared-partition says whether the bench can make one.',
                  ),
              ]),
        ...(flags !== undefined && (flags & VERIFICATION_OFF) === VERIFICATION_OFF
            ? []
            : [
                  _(
                      'Android still checks its system partition at the start, so it would not start with a changed one. The vbmeta partition has to switch that off.',
                  ),
              ]),
        ...(view
            ? []
            : [
                  _(
                      'The kernel of this Android has no sdcardfs. The bench knows no other way yet to show the shared files to its apps.',
                  ),
              ]),
    ];
}

/** What a person agrees to. */
export interface SharedFoldersPlan {
    readonly model: PhoneModel;
    readonly port: string;
    readonly folders: readonly SharedFolder[];
    /** The zip of the installed Android, whose updater installs the Android side. Without it only the choice is written. */
    readonly rom?: {
        readonly file: string;
        readonly sha256: string;
        /** Somebody gave the checksum, and it is right. */
        readonly checked: boolean;
        /** Of the program in it that runs: the file could change after the question. */
        readonly updaterSha256: string;
    };
    /** The recovery to open: the path of an image, or of the zip that holds it. */
    readonly recovery: string;
    readonly recoverySha256: string;
    /** Somebody named that file. Else it is from `rom` or from the capture of this phone. */
    readonly recoveryGiven: boolean;
    readonly backedUp: boolean;
}

/** Like `packageConfirmation`: it names all that is written and all that runs. */
export const sharedFoldersConfirmation = ({
    model,
    port,
    folders,
    rom,
    recoverySha256,
}: SharedFoldersPlan): string =>
    [
        `SHARE ${folders.join(',') || 'none'}`,
        rom === undefined
            ? 'CHOICE ONLY'
            : `WITH ${rom.sha256}${rom.checked ? '' : ' UNCHECKED'} UPDATER ${rom.updaterSha256}`,
        `IN ${recoverySha256} ON ${model.codename} AT ${port}`,
    ].join(' ');

export function requireSharedFoldersConfirmation(plan: SharedFoldersPlan, given: string | undefined): void {
    const confirmation = sharedFoldersConfirmation(plan);
    if (given === confirmation) return;
    throw new UsageError(
        fmt(_('this changes the phone; confirm it with exactly: {confirmation}'), { confirmation }),
    );
}
