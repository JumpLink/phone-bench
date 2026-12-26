// Which systems a phone can get, and what an install is made of.
//
// Everything here is data. A provider reads the published index of a system
// into releases, `planInstall` turns a release into steps, and the host runs
// the steps. A plan is complete before the first byte is written, so a person
// can read all of it first.

import type { KeyId } from '../guide/profiles.js';

/** The systems the bench knows. */
export type SystemId =
    | 'nura'
    | 'mobian'
    | 'vibeos'
    | 'cheip-os'
    | 'denial'
    | 'lineageos'
    | 'e-os'
    | 'grapheneos'
    | 'calyxos'
    | 'ubuntu-touch'
    | 'iode-os'
    | 'sailfish-os'
    | 'droidian'
    | 'omamobile'
    | 'miui';

export interface SystemInfo {
    readonly id: SystemId;
    readonly name: string;
    readonly family: 'android' | 'linux';
    /** One sentence for a person. */
    readonly summary: () => string;
    readonly homepage: string;
    /** The install guide of the project itself: what counts when it differs from the bench. */
    readonly guide: string;
    /** The project's own installer, when it has one. */
    readonly installer?: { readonly name: string; readonly url: string };
}

/** What the bench could read from a phone on the cable. Every field may be missing. */
export interface PhoneFacts {
    readonly link: 'fastboot' | 'fastbootd' | 'adb' | 'recovery' | 'sideload' | 'usb';
    /** Never part of a report. */
    readonly serial?: string;
    /** `getvar product`, `ro.product.device`, `ro.build.product`, the USB product label. */
    readonly names: readonly string[];
    readonly manufacturer?: string;
    readonly model?: string;
    /** undefined: the phone did not say. */
    readonly unlocked?: boolean;
    /**
     * The phone runs the install screen of this system, a fastboot of its own.
     * Only an unlocked bootloader starts one, and it answers no lock state.
     */
    readonly installScreen?: SystemId;
    readonly currentSlot?: 'a' | 'b';
    readonly slotCount?: number;
    readonly batteryOk?: boolean;
    /** The major Android version of the running system or firmware. */
    readonly androidVersion?: number;
    /** The running system is the phone maker's own, so its version is also that of the firmware. */
    readonly makerSystem?: boolean;
    /** This computer has a backup of the data that exists only in this phone. */
    readonly backedUp?: boolean;
}

/** A phone model. `codename` is the Android one (`fajita`); the key of every table. */
export interface PhoneModel {
    readonly codename: string;
    readonly vendor: string;
    readonly name: string;
    /** Other names the bootloader or a project uses, e.g. `OnePlus6T`, `oneplus-fajita`. */
    readonly aliases: readonly string[];
}

/** How sure the bench is about the model. Only `exact` may be written to. */
export type Match =
    | { readonly kind: 'exact'; readonly model: PhoneModel }
    /** One name fits several models: the person chooses, and an install stays blocked. */
    | { readonly kind: 'ambiguous'; readonly models: readonly PhoneModel[] }
    | { readonly kind: 'unknown'; readonly names: readonly string[] };

/** How a download is checked. A file nobody vouches for is not an option. */
export type Check =
    | { readonly kind: 'sha256'; readonly sha256: string }
    /** A line of a checksum file, itself signed when `signature` is set. */
    | { readonly kind: 'sha256-file'; readonly url: string; readonly signature?: Signature }
    | { readonly kind: 'signature'; readonly signature: Signature };

export type Signature =
    | { readonly kind: 'ssh'; readonly url: string; readonly key: PinnedKey; readonly namespace: string }
    | { readonly kind: 'pgp'; readonly url: string; readonly key: PinnedKey };

/** The name of a key pinned in `keys.ts`. */
export type PinnedKey = string;

export interface ImageFile {
    /** How the steps name it: `boot`, `userdata`, `zip`. Unique in a release. */
    readonly role: string;
    readonly name: string;
    readonly url: string;
    /** Bytes of the download, when the index says so. */
    readonly size?: number;
    readonly check: Check;
    /** What must happen before it can be flashed. `member` is the file inside a zip or tar. */
    readonly unpack?:
        | { readonly kind: 'xz' | 'zstd' }
        | { readonly kind: 'zip' | 'tar.xz'; readonly member: string }
        /** gzip notes no size above 4 GB, so the release has to know that of the member. */
        | { readonly kind: 'tar.gz'; readonly member: string; readonly bytes: number };
}

export interface Release {
    readonly system: SystemId;
    readonly codename: string;
    readonly version: string;
    /** `stable`, `edge`, `community`. */
    readonly channel: string;
    /** A user interface or build variant: `phosh`, `gnome-mobile`. */
    readonly variant?: string;
    /** ISO date. */
    readonly date: string;
    readonly files: readonly ImageFile[];
}

/**
 * The partitions a plan may write. Never the bootloader, the modem, EFS,
 * persist or the partition table: a mistake there cannot be undone. The order for
 * the recovery goes into `misc`, but a plan cannot name a file for it.
 */
export const WRITABLE_PARTITIONS = [
    'boot',
    'init_boot',
    'vendor_boot',
    'vendor_kernel_boot',
    'dtbo',
    'vbmeta',
    'vbmeta_system',
    'recovery',
    'system',
    // The container of the system partitions, and what the maker adds for a region: only whole, from the maker.
    'super',
    'cust',
    'userdata',
] as const;
export type Partition = (typeof WRITABLE_PARTITIONS)[number];

export type InstallStep =
    | {
          readonly kind: 'flash';
          readonly partition: Partition;
          readonly file: string;
          readonly flags?: readonly ('--disable-verity' | '--disable-verification')[];
          /** `all` only where the project's own guide says so. */
          readonly slot?: 'active' | 'all';
      }
    | { readonly kind: 'erase'; readonly partition: 'boot' | 'dtbo' | 'userdata' | 'metadata' }
    /** Starts an image once, without writing it. */
    | { readonly kind: 'boot'; readonly file: string }
    /** `sideload`: into the recovery, with the order to wait for a package (`bootloader-message.ts`). */
    | {
          readonly kind: 'reboot';
          readonly to: 'bootloader' | 'recovery' | 'sideload' | 'system';
          readonly opened?: WhenOpened;
      }
    /** `adb sideload`; the phone waits in its recovery. `restarts`: it had the order, and starts the system itself. */
    | { readonly kind: 'sideload'; readonly file: string; readonly restarts?: true }
    /**
     * Something only a person can do. `until` ends it by itself when the phone shows up there.
     * After `installScreen` the bench writes only to the install screen of this system, until the
     * next restart: the bootloader speaks fastboot too, but there the images would go elsewhere.
     */
    | {
          readonly kind: 'person';
          readonly text: () => string;
          readonly until?: 'fastboot' | 'recovery' | 'sideload' | 'installScreen';
          /** The keys the text talks about, for a drawing. */
          readonly keys?: readonly KeyId[];
          readonly opened?: WhenOpened;
      };

/**
 * What becomes of a step in the recovery when the bench can open that recovery and install there itself:
 * nobody has to do it, or the bench restarts the phone instead.
 */
export type WhenOpened = 'skip' | 'restart';

/** The file of a release that is its recovery. */
export const RECOVERY_ROLE = 'recovery-image';

/** Whether an install was ever seen to work. */
export type Evidence =
    /** Nobody has reported a run of this system on this model. */
    | { readonly kind: 'untested' }
    | { readonly kind: 'worked' | 'failed' | 'mixed'; readonly reports: readonly TestedInstall[] };

/** One confirmed report. The list is in `tested.ts`. */
export interface TestedInstall {
    readonly system: SystemId;
    readonly codename: string;
    readonly version: string;
    readonly variant?: string;
    readonly date: string;
    readonly result: 'worked' | 'failed';
    /** The public issue the entry comes from. */
    readonly issue?: string;
    readonly note?: string;
}

/** What a person sees for one system on one phone. */
export interface Offer {
    readonly system: SystemInfo;
    /**
     * `automatic`: the bench runs the install. `guided`: the project supports the
     * phone, but its own installer or guide does the work.
     */
    readonly support: 'automatic' | 'guided';
    readonly releases: readonly Release[];
    readonly evidence: Evidence;
    /** Why it is only guided, or what to know first. */
    readonly notes: readonly string[];
    /** The page to open for a guided install. */
    readonly url: string;
}

export interface InstallPlan {
    /** A short hash over the release and the steps: another plan needs another confirmation. */
    readonly id: string;
    readonly model: PhoneModel;
    readonly release: Release;
    readonly evidence: Evidence;
    readonly steps: readonly InstallStep[];
    /** What is gone afterwards, in plain words. */
    readonly erases: readonly string[];
    readonly warnings: readonly string[];
    readonly downloadBytes?: number;
    /** The slot the phone ran from when the plan was made. */
    readonly slot?: 'a' | 'b';
}

/** What a finished or failed run says about itself. Holds nothing that names a person or one phone. */
export interface InstallRecord {
    readonly planId: string;
    readonly system: SystemId;
    readonly codename: string;
    readonly version: string;
    readonly channel: string;
    readonly variant?: string;
    readonly startedAt: string;
    readonly result: 'done' | 'failed';
    /** The step that failed, counted from 1. */
    readonly failedStep?: number;
    readonly steps: readonly {
        readonly text: string;
        /** The text for the report, when the person reads another language. */
        readonly english?: string;
        readonly result: 'done' | 'failed' | 'skipped';
        readonly seconds: number;
    }[];
    /** The last lines of a failure, already cleaned. */
    readonly error?: string;
    /** Whether the bench opened the recovery and installed there itself. Missing when no step asked for it. */
    readonly recovery?: { readonly opened: true } | { readonly opened: false; readonly reason: string };
    readonly tools: Readonly<Record<string, string>>;
}
