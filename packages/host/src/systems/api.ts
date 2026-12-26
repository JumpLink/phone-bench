// What the frontends need from the machine to offer and install a system.
//
// The CLI, the MCP tools and the app all use this one interface. The app's
// tests and its demo mode pass a fake one.

import type { ComputerState } from './computer.js';
import type {
    AndroidUpdatePlan,
    BootTry,
    FetchedLog,
    InstallPlan,
    InstallRecord,
    Match,
    Offer,
    PackagePlan,
    PhoneBackup,
    PhoneCapture,
    PhoneFacts,
    PhoneModel,
    Release,
    SharedFolder,
    SharedFoldersPlan,
    LinuxRoom,
    PlannedPartition,
    PartitionChangePlan,
    SharedPartitionPlan,
    SystemId,
    TryPlan,
    UsbEvent,
} from '@phone-bench/core';

/** A phone on the cable. */
export interface DetectedPhone {
    /** The sysfs port, e.g. `1-2.3`; it stays the same while the phone restarts. */
    readonly port: string;
    readonly facts: PhoneFacts;
    readonly match: Match;
    /** What stands in the way, for a person: no permission, USB debugging not allowed yet. */
    readonly problem?: string;
}

export interface OfferList {
    readonly offers: readonly Offer[];
    /** Indexes that could not be read. The other offers are still good. */
    readonly problems: readonly { readonly system: SystemId; readonly error: string }[];
}

export type InstallEvent =
    | { readonly kind: 'download'; readonly file: string; readonly received: number; readonly total?: number }
    | { readonly kind: 'verify' | 'unpack'; readonly file: string }
    /** Everything is downloaded and checked; the first write comes next. */
    | { readonly kind: 'ready' }
    /** Before the first write the bench saves what exists only in this phone. */
    | { readonly kind: 'backup'; readonly partition: string }
    /** Saved at `path`, or why not. The install goes on: it does not write to these partitions. */
    | { readonly kind: 'backup-done'; readonly path?: string; readonly problem?: string }
    | { readonly kind: 'step'; readonly index: number; readonly text: string }
    /** The person has to act. The run goes on when the phone shows up, or with `continue`. */
    | { readonly kind: 'person'; readonly index: number; readonly text: string; readonly waits: boolean }
    | { readonly kind: 'step-done'; readonly index: number };

export interface InstallOptions {
    /** The port of the phone. */
    readonly port: string;
    /** `installConfirmation(plan)`, given by the person. */
    readonly confirm?: string;
    readonly onEvent?: (event: InstallEvent) => void;
    /** Resolves when the person says that a step without `until` is done. */
    readonly personDone?: (index: number) => Promise<void>;
    /** Asked before the first write only: a run that writes is never cut off. */
    readonly cancelled?: () => boolean;
}

/** A record on this computer, with what must stay out of a report. */
export interface StoredRecord {
    readonly id: string;
    readonly record: InstallRecord;
    /** The serial and the like, for `reportText`. */
    readonly secrets: readonly string[];
}

/** A backup on this computer. `path` is its directory. */
export interface StoredBackup {
    readonly id: string;
    readonly path: string;
    readonly backup: PhoneBackup;
}

/** The drivers and hardware facts of a phone on this computer. `path` is its directory. */
export interface StoredCapture {
    readonly id: string;
    readonly path: string;
    readonly capture: PhoneCapture;
}

export interface LinuxCaptureRequest {
    /** What `ssh` takes: an alias of `~/.ssh/config` or `user@host`. */
    readonly host: string;
    /** For a phone whose device tree the bench does not know. */
    readonly codename?: string | undefined;
    /** Trust no host key on first contact. */
    readonly strictHostKey?: boolean;
    /** Forget the stored key of the host first, after a reinstall. */
    readonly acceptNewHostKey?: boolean;
    readonly onPart?: (name: string, index: number, count: number) => void;
}

export type TryEvent =
    /** The phone restarts into its bootloader. */
    | { readonly kind: 'bootloader' }
    /** The image goes to the phone now. */
    | { readonly kind: 'start' }
    | { readonly kind: 'usb'; readonly event: UsbEvent }
    /** Android is back, and the bench asks for the kept log. */
    | { readonly kind: 'log' };

export interface TryOptions {
    /** `tryConfirmation(plan)`, after the person said yes. */
    readonly confirm?: string | undefined;
    /** How long to watch the USB port. */
    readonly seconds?: number | undefined;
    readonly onEvent?: (event: TryEvent) => void;
}

export interface PackageRequest {
    /** A package for the recovery. */
    readonly file: string;
    /** What the project of the file says its SHA-256 is. */
    readonly sha256?: string | undefined;
    /** The recovery image of the installed system; default the one in the newest capture of the phone. */
    readonly recovery?: string | undefined;
    /** Leave the phone in its recovery, for another file. */
    readonly stay?: boolean | undefined;
}

export type PackageEvent =
    /** `bootloader` and `restart`: the phone restarts. `open`: the recovery starts from memory. */
    // `save` and `write`: only an update of a second Android, before and after its installer.
    // `resize`, `table` and `format`: only a change of the partition for the shared folders.
    {
        readonly kind:
            | 'bootloader'
            | 'open'
            | 'save'
            | 'run'
            | 'write'
            | 'resize'
            | 'table'
            | 'format'
            | 'restart';
    };

export interface PackageOptions {
    /** `packageConfirmation(plan)`, after the person said yes. */
    readonly confirm?: string | undefined;
    readonly onEvent?: (event: PackageEvent) => void;
    /** Asked until the installer runs: then nothing cuts it off. */
    readonly cancelled?: () => boolean;
}

export interface PackageResult {
    /** What the installer showed. */
    readonly lines: readonly string[];
}

/** What a phone says about the folders its two systems share. */
export interface SharedFoldersState {
    /** The phone has the partition for them. */
    readonly partition: boolean;
    readonly folders: readonly SharedFolder[];
    /**
     * The files of the bench in Android: `other` are older or changed ones. `unknown` when another system
     * than Android answers.
     */
    readonly android: 'current' | 'other' | 'none' | 'unknown';
    /** What is in the way. */
    readonly problems: readonly string[];
}

export interface SharedFoldersRequest {
    readonly folders: readonly SharedFolder[];
    /** The zip of the installed Android; without it only the choice is written. */
    readonly rom?: string | undefined;
    /** What the project of that zip says its SHA-256 is. */
    readonly sha256?: string | undefined;
    /** The recovery image of that Android; default the one in `rom`, then the one in the newest capture. */
    readonly recovery?: string | undefined;
}

/** The room on a phone for the partition of the shared folders. */
export interface SharedPartitionState {
    readonly sectorSize: number;
    /** The whole table, by number. */
    readonly partitions: readonly PlannedPartition[];
    /**
     * Missing when the file system of Linux is one the bench cannot make smaller. Without `largestShared` when
     * the phone has a partition `shared` already.
     */
    readonly room?: Omit<LinuxRoom, 'largestShared'> & Partial<Pick<LinuxRoom, 'largestShared'>>;
    /** Only when somebody named a size. */
    readonly plan?: Omit<SharedPartitionPlan, 'ends'>;
    /** What is in the way. */
    readonly problems: readonly string[];
}

export interface PartitionChangeRequest {
    /** How large `shared` gets; undefined takes it away instead. */
    readonly bytes?: number | undefined;
    /** The recovery image of the Android; default the one in the newest capture. */
    readonly recovery?: string | undefined;
    /** Of the new partition. Only a job names one, so that it makes the table the person agreed to. */
    readonly guid?: string | undefined;
}

/** What taking `shared` away would do. */
export type PartitionWayBack = Pick<
    PartitionChangePlan,
    'linux' | 'linuxNow' | 'shared' | 'lost' | 'brokeOff'
>;

export interface PartitionChangeResult {
    /** Where the old and the new table are saved on this computer; missing when the table stayed. */
    readonly saved?: string;
}

export interface AndroidUpdateRequest {
    /** The zip of the new Android. */
    readonly file: string;
    /** What the project of that zip says its SHA-256 is. */
    readonly sha256?: string | undefined;
    /** The recovery to run it in; default the one in the zip, then the one in the newest capture. */
    readonly recovery?: string | undefined;
    /** The saved boot image of the Linux, after an update that broke off. */
    readonly boot?: string | undefined;
}

export interface AndroidUpdateResult extends PackageResult {
    /** The start image of the Linux on this computer. */
    readonly boot: string;
}

/** A try or a fetched log on this computer. Without `path` there was nothing to keep. */
export interface StoredTry<T extends BootTry | FetchedLog> {
    readonly id: string;
    readonly path?: string;
    readonly record: T;
}

export interface SystemsBackend {
    /** The computer the bench runs on, read anew. */
    computer(): ComputerState;
    phones(): Promise<readonly DetectedPhone[]>;
    /** With `refresh` the indexes are fetched again; else a copy younger than an hour is good. */
    offers(model: PhoneModel, refresh?: boolean): Promise<OfferList>;
    plan(model: PhoneModel, release: Release, facts: PhoneFacts): InstallPlan;
    /**
     * Downloads, checks and writes. Holds the lease of the phone. A failed step
     * ends the run and is in the record; only a refusal before the first write throws.
     */
    install(plan: InstallPlan, options: InstallOptions): Promise<StoredRecord>;
    /** Saves the partitions that exist only in this phone. Reads the phone; the files stay on this computer. */
    backup(
        port: string,
        onPart?: (partition: string, index: number, count: number) => void,
    ): Promise<StoredBackup>;
    /**
     * Saves what a port to this phone needs: drivers, firmware and the hardware facts. Reads the
     * phone. Without root it takes the files and facts a shell may read.
     */
    capture(
        port: string,
        onPart?: (name: string, index: number, count: number) => void,
    ): Promise<StoredCapture>;
    /** Saves the hardware facts of a phone that runs Linux, over SSH. Reads only; there are no images. */
    captureLinux(request: LinuxCaptureRequest): Promise<StoredCapture>;
    /** Takes the kernel and the drivers out of the download of a system. Needs no phone. */
    captureRelease(release: Release, onEvent?: (event: InstallEvent) => void): Promise<StoredCapture>;
    /**
     * Checks a boot image against the newest capture of this model. Throws when the image cannot start
     * or the phone cannot take it. Does not touch the phone.
     */
    planTry(model: PhoneModel, phone: DetectedPhone, image: string): Promise<TryPlan>;
    /** Starts the image once from memory and watches the USB port. The bench writes nothing to the phone. */
    tryBoot(plan: TryPlan, options: TryOptions): Promise<StoredTry<BootTry>>;
    /**
     * Checks a package and the recovery it will run in. Throws when the bench cannot open that recovery or the
     * phone cannot take it. Does not touch the phone.
     */
    planPackage(model: PhoneModel, phone: DetectedPhone, request: PackageRequest): Promise<PackagePlan>;
    /** Starts the opened recovery from memory and runs the package in it as root. Throws when it fails. */
    installPackage(plan: PackagePlan, options: PackageOptions): Promise<PackageResult>;
    /** Checks an update for the Android beside a Linux. Throws when it does not fit. Does not touch the phone. */
    planAndroidUpdate(
        model: PhoneModel,
        phone: DetectedPhone,
        request: AndroidUpdateRequest,
    ): Promise<AndroidUpdatePlan>;
    /** Runs it in the opened recovery and puts the start images of both systems back. Throws when it fails. */
    updateAndroid(plan: AndroidUpdatePlan, options: PackageOptions): Promise<AndroidUpdateResult>;
    /** Reads which folders the two systems of a phone share. Needs root. */
    sharedFolders(port: string): Promise<SharedFoldersState>;
    /** Checks the files for a new choice. Throws when they do not fit. Does not touch the phone. */
    planSharedFolders(
        model: PhoneModel,
        phone: DetectedPhone,
        request: SharedFoldersRequest,
    ): Promise<SharedFoldersPlan>;
    /** Writes the choice and, with a zip, the Android side, in the opened recovery. Throws when it fails. */
    shareFolders(plan: SharedFoldersPlan, options: PackageOptions): Promise<SharedFoldersState>;
    /** Reads whether there is room for the partition `shared`; with `bytes` also what a cut would make. Needs root. */
    sharedPartition(port: string, bytes?: number): Promise<SharedPartitionState>;
    /**
     * The way back when a change of this computer left a partition table that is not whole; undefined when the table is.
     * Does not touch the phone when this computer never changed a table. Needs root.
     */
    brokenPartition(codename: string, port: string): Promise<PartitionWayBack | undefined>;
    /** Reads what taking that partition away would do. Throws when there is nothing to take back. Needs root. */
    partitionWayBack(codename: string, port: string): Promise<PartitionWayBack>;
    /** Reads the phone for a change of that partition. Throws when it cannot be made. Changes nothing. */
    planPartitionChange(
        model: PhoneModel,
        phone: DetectedPhone,
        request: PartitionChangeRequest,
    ): Promise<PartitionChangePlan>;
    /**
     * Changes the file system of Linux and the partition table, in the opened recovery. A failure after the first
     * step is a `PartitionChangeFailed`.
     */
    changePartition(plan: PartitionChangePlan, options: PackageOptions): Promise<PartitionChangeResult>;
    /** Fetches the kept log of the kernel before from a phone that runs Android now. Needs root. */
    keptLog(port: string): Promise<StoredTry<FetchedLog>>;
    /** The newest first. */
    captures(): readonly StoredCapture[];
    /** The newest first. */
    records(): readonly StoredRecord[];
}
