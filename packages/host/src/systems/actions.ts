// What the commands and the MCP tools do with a `SystemsBackend`, as plain
// records. Both frontends call these, so both show the same.

import {
    DRIVER_AREAS,
    FEEDBACK_CHECKS,
    InstallError,
    UsageError,
    _,
    bootloaderExtract,
    backupGaps,
    evidenceHint,
    evidenceName,
    fmt,
    installConfirmation,
    matchPhone,
    packageConfirmation,
    packageQuestion,
    androidUpdateConfirmation,
    androidUpdateQuestion,
    sharedFoldersConfirmation,
    sharedFoldersQuestion,
    partitionTried,
    partitionConfirmation,
    partitionQuestion,
    wayBackTexts,
    portState,
    recognitionHint,
    recoveryNote,
    reportText,
    reportTitle,
    reportUrl,
    requireReady,
    stepText,
    texts,
    tryConfirmation,
    tryQuestion,
} from '@phone-bench/core';
import type {
    BootFinding,
    ImageTarget,
    BootTry,
    DriverArea,
    Evidence,
    Feedback,
    FetchedLog,
    FileDifference,
    FeedbackCheck,
    InstallPlan,
    InstallRecord,
    Offer,
    PackagePlan,
    AndroidUpdatePlan,
    SharedFolder,
    SharedFoldersPlan,
    PartitionChangePlan,
    PlannedPartition,
    PhoneModel,
    PortReport,
    Release,
    TryPlan,
    UsbEvent,
} from '@phone-bench/core';

import { checkBoot } from './boot-check.js';
import { writeRecoveryImage } from './boot-for-recovery.js';
import { sha256Of } from './files.js';
import { capturedBootloaderLogs } from './bootloader-log.js';
import { requireTrySeconds } from './boot-try.js';
import { captureFiles } from './capture-files.js';
import type { CaptureFiles } from './capture-files.js';
import { HARDWARE_PAGE, hardwarePage, readFacts } from './capture.js';
import { compareCaptures } from './compare.js';
import type { ImageComparison } from './compare.js';
import type {
    DetectedPhone,
    InstallEvent,
    InstallOptions,
    LinuxCaptureRequest,
    PackageEvent,
    PackageOptions,
    PackageRequest,
    AndroidUpdateRequest,
    SharedFoldersRequest,
    PartitionChangeRequest,
    PartitionWayBack,
    SharedFoldersState,
    SharedPartitionState,
    StoredCapture,
    StoredTry,
    SystemsBackend,
    TryEvent,
} from './api.js';
import { messageOf } from './seams.js';

const phoneName = ({ vendor, name }: PhoneModel): string => `${vendor} ${name}`;

/** A phone without its serial: the port is enough to choose one. */
export interface PhoneRecord {
    readonly port: string;
    /** The model for a person, or that it is not known. */
    readonly phone: string;
    /** Only with an exact match. */
    readonly codename?: string;
    readonly match: DetectedPhone['match']['kind'];
    readonly link: string;
    readonly names: readonly string[];
    readonly unlocked?: boolean;
    readonly battery_ok?: boolean;
    readonly current_slot?: string;
    readonly android_version?: number;
    /** The data that exists only in this phone is saved on this computer. */
    readonly backed_up: boolean;
    readonly problem?: string;
}

function phoneRecord({ port, facts, match, problem }: DetectedPhone): PhoneRecord {
    const lost = match.kind !== 'exact' && (facts.link === 'fastboot' || facts.link === 'fastbootd');
    const hint = problem ?? (lost ? recognitionHint() : undefined);
    let phone = _('unknown model');
    if (match.kind === 'exact') phone = phoneName(match.model);
    if (match.kind === 'ambiguous') phone = match.models.map(phoneName).join(' / ');
    return {
        port,
        phone,
        ...(match.kind === 'exact' && { codename: match.model.codename }),
        match: match.kind,
        link: facts.link,
        names: facts.names,
        ...(facts.unlocked !== undefined && { unlocked: facts.unlocked }),
        ...(facts.batteryOk !== undefined && { battery_ok: facts.batteryOk }),
        ...(facts.currentSlot !== undefined && { current_slot: facts.currentSlot }),
        ...(facts.androidVersion !== undefined && { android_version: facts.androidVersion }),
        backed_up: facts.backedUp === true,
        ...(hint !== undefined && { problem: hint }),
    };
}

export async function systemPhones(
    backend: SystemsBackend,
): Promise<{ readonly phones: readonly PhoneRecord[]; readonly hint?: string }> {
    const phones = (await backend.phones()).map(phoneRecord);
    const { problem, cable } = backend.computer();
    const hint = phones.length === 0 ? cable : problem;
    return { phones, ...(hint !== undefined && { hint }) };
}

/** A backup without the serial. The files themselves name the phone. */
export interface BackupRecord {
    readonly backup_id: string;
    readonly codename: string;
    /** The directory on this computer. */
    readonly path: string;
    readonly saved: readonly { readonly partition: string; readonly kind: string; readonly bytes: number }[];
    /** Partitions the phone has but does not use. */
    readonly empty: readonly string[];
    readonly failed: readonly { readonly partition: string; readonly error: string }[];
    readonly notes: readonly string[];
}

/** Saves the partitions that exist only in the phone. */
export async function systemBackup(
    backend: SystemsBackend,
    request: { readonly port?: string },
    say?: (line: string) => void,
): Promise<BackupRecord> {
    const { port } = await choosePhone(backend, request.port);
    const { id, path, backup } = await backend.backup(port, (partition, index, count) =>
        say?.(fmt(_('Saving {partition} ({number} of {count})'), { partition, number: index + 1, count })),
    );
    const changing = backup.parts.filter((part) => part.changing && !part.empty);
    return {
        backup_id: id,
        codename: backup.codename,
        path,
        saved: backup.parts
            .filter(({ empty }) => !empty)
            .map(({ partition, kind, bytes }) => ({ partition, kind, bytes })),
        empty: backup.parts.filter(({ empty }) => empty).map(({ partition }) => partition),
        failed: backup.failed,
        notes: [
            ...backupGaps(backup),
            ...(changing.length === 0
                ? []
                : [
                      fmt(
                          _(
                              'The phone wrote to {partitions} meanwhile. A backup from the recovery is cleaner.',
                          ),
                          { partitions: changing.map(({ partition }) => partition).join(', ') },
                      ),
                  ]),
            _(
                'The files hold the IMEI and fit only this one phone. Keep them private, and keep a copy somewhere else.',
            ),
        ],
    };
}

export interface PhoneCaptureRecord {
    readonly capture_id: string;
    readonly codename: string;
    /** The directory on this computer, and in it the page about the hardware. */
    readonly path: string;
    readonly hardware?: string;
    readonly system: string;
    readonly root: boolean;
    readonly images: readonly { readonly partition: string; readonly kind: string; readonly bytes: number }[];
    /** The driver files as one tar, when there are no images of them. */
    readonly files?: { readonly name: string; readonly bytes: number };
    readonly facts: readonly string[];
    readonly missing: readonly { readonly name: string; readonly error: string }[];
    readonly notes: readonly string[];
}

/** Saves the drivers, the firmware and the hardware facts of the phone. */
export async function systemCapture(
    backend: SystemsBackend,
    request: { readonly port?: string },
    say?: (line: string) => void,
): Promise<PhoneCaptureRecord> {
    const { port } = await choosePhone(backend, request.port);
    const stored = await backend.capture(port, (partition, index, count) =>
        say?.(fmt(_('Saving {partition} ({number} of {count})'), { partition, number: index + 1, count })),
    );
    return {
        ...captureRecord(stored),
        hardware: `${stored.path}/${HARDWARE_PAGE}`,
        notes: [
            ...(stored.capture.root
                ? []
                : [
                      _(
                          'The phone gives no root, so there are no images: only the files and facts everybody may read.',
                      ),
                  ]),
            ...bootloaderExtract(capturedBootloaderLogs(stored)),
            _(
                'The drivers and the firmware belong to their makers: do not publish them. The page about the hardware is made to be shown to others.',
            ),
        ],
    };
}

/** Takes the kernel and the drivers out of the download of a system, without touching a phone. */
export async function systemCaptureRelease(
    backend: SystemsBackend,
    models: readonly PhoneModel[],
    request: PlanRequest & { readonly codename?: string },
    say: (line: string) => void = () => undefined,
): Promise<PhoneCaptureRecord> {
    const model = await chooseModel(backend, models, request);
    const release = chooseRelease(await chooseOffer(backend, model, request.system), request);
    return {
        ...captureRecord(await backend.captureRelease(release, eventLines(0, say))),
        notes: [_('The drivers and the firmware belong to their makers: do not publish them.')],
    };
}

/** Saves the hardware facts of a phone that runs Linux. */
export async function systemCaptureLinux(
    backend: SystemsBackend,
    request: Omit<LinuxCaptureRequest, 'onPart'>,
    say?: (line: string) => void,
): Promise<PhoneCaptureRecord> {
    const stored = await backend.captureLinux({
        ...request,
        onPart: (partition, index, count) =>
            say?.(
                fmt(_('Saving {partition} ({number} of {count})'), { partition, number: index + 1, count }),
            ),
    });
    return {
        ...captureRecord(stored),
        hardware: `${stored.path}/${HARDWARE_PAGE}`,
        notes: [
            ...(stored.capture.root
                ? []
                : [
                      _(
                          'Not read as root: what only root may read is missing, above all which drivers wait for others.',
                      ),
                  ]),
            ...bootloaderExtract(capturedBootloaderLogs(stored)),
            _('With a capture of its Android, system-port-state says how far Linux is on this phone.'),
        ],
    };
}

const isAndroid = ({ capture }: StoredCapture): boolean =>
    capture.kind !== 'linux' && capture.facts.length > 0;

/** One stored capture; without an id the newest one that `fits`, which is one with facts. */
function storedCapture(
    backend: SystemsBackend,
    id: string | undefined,
    fits: (stored: StoredCapture) => boolean = ({ capture }) => capture.facts.length > 0,
): StoredCapture {
    const captures = backend.captures();
    const found = captures.find((one) => (id === undefined ? fits(one) : one.id === id));
    if (found !== undefined) return found;
    throw new UsageError(
        fmt(_('there is no such capture; there are: {captures}'), {
            captures: captures.map((one) => one.id).join(', ') || '-',
        }),
    );
}

export interface HardwareRecord {
    readonly capture_id: string;
    /** Markdown, in English. */
    readonly text: string;
}

/** The page about the hardware of a capture, and what the mainline kernel knows of it today. */
export function systemHardware(
    backend: SystemsBackend,
    request: { readonly capture?: string },
): HardwareRecord {
    const stored = storedCapture(backend, request.capture);
    if (stored.capture.facts.length === 0) {
        throw new UsageError(_('this capture comes from a download and says nothing about the hardware'));
    }
    return { capture_id: stored.id, text: hardwarePage(stored) };
}

export interface PortStateRecord extends PortReport {
    readonly codename: string;
    readonly linux: { readonly capture_id: string; readonly system: string };
    readonly android: { readonly capture_id: string; readonly system: string };
}

/** What Linux does with every chip Android proves to be in the phone. */
export function systemPortState(
    backend: SystemsBackend,
    request: { readonly linux?: string | undefined; readonly android?: string | undefined },
): PortStateRecord {
    const isLinuxCapture = ({ capture }: StoredCapture): boolean => capture.kind === 'linux';
    // Without this list nothing is proven.
    const hasChips = (one: StoredCapture): boolean =>
        isAndroid(one) && one.capture.facts.includes('chips.txt');
    const pick = (
        id: string | undefined,
        fits: (one: StoredCapture) => boolean,
        problem: string,
    ): StoredCapture => {
        const found = id === undefined ? backend.captures().find(fits) : storedCapture(backend, id);
        if (found === undefined || !fits(found)) throw new UsageError(problem);
        return found;
    };
    const { linux: linuxId, android: androidId } = request;
    const wanted = androidId === undefined ? undefined : storedCapture(backend, androidId).capture.codename;
    const linux = pick(
        linuxId,
        (one) => isLinuxCapture(one) && (wanted === undefined || one.capture.codename === wanted),
        _('there is no such capture of a phone that runs Linux; make one with system-capture --ssh'),
    );
    const { codename } = linux.capture;
    const android = pick(
        androidId,
        (one) => hasChips(one) && one.capture.codename === codename,
        fmt(
            _(
                'there is no such capture of a {codename} that runs Android, with its chips; make one with system-capture',
            ),
            { codename },
        ),
    );
    const side = ({ id, capture }: StoredCapture) => ({ capture_id: id, system: printable(capture.system) });
    return {
        codename,
        linux: side(linux),
        android: side(android),
        ...portState(readFacts(android), readFacts(linux).facts),
    };
}

export interface FilesRequest {
    readonly capture?: string;
    readonly partition?: string;
    readonly path?: string;
    readonly area?: string;
    /** A new or empty directory for copies. */
    readonly to?: string;
}

export interface FilesRecord extends CaptureFiles {
    readonly capture_id: string;
    readonly bytes: number;
    readonly copied_to?: string;
    readonly notes: readonly string[];
}

/** The files inside the images of a capture, and copies of them. */
export function systemFiles(backend: SystemsBackend, request: FilesRequest): FilesRecord {
    // A capture of Linux has no images.
    const stored = storedCapture(backend, request.capture, isAndroid);
    const { partition, path, to } = request;
    const area = DRIVER_AREAS.find((one) => one === request.area);
    if (request.area !== undefined && area === undefined) {
        throw new UsageError(fmt(_('choose one of: {choices}'), { choices: DRIVER_AREAS.join(', ') }));
    }
    const found = captureFiles(
        stored,
        {
            ...(partition !== undefined && { partition }),
            ...(path !== undefined && { path }),
            ...(area !== undefined && { area }),
        },
        to,
    );
    return {
        capture_id: stored.id,
        ...found,
        bytes: found.files.reduce((sum, { bytes }) => sum + bytes, 0),
        ...(to !== undefined && {
            copied_to: to,
        }),
        notes:
            to === undefined
                ? []
                : [_('The drivers and the firmware belong to their makers: do not publish them.')],
    };
}

export interface BootCheckRecord {
    /** The capture the image was compared with. */
    readonly capture_id?: string;
    readonly version: number;
    readonly page_size: number;
    readonly kernel: { readonly bytes: number; readonly form: string };
    readonly ramdisk_bytes: number;
    readonly command_line: string;
    /** The names in the device trees of the image. */
    readonly device_trees: readonly { readonly model: string; readonly compatible: readonly string[] }[];
    readonly findings: readonly BootFinding[];
    /** Nothing was found that keeps this phone from starting it. It is no promise that it starts. */
    readonly may_start: boolean;
}

const printable = (text: string): string => text.replace(/\p{Cc}/gu, '?');

/** What would keep a phone from starting this boot image. Needs no phone, but a capture of it helps. */
export function systemBootCheck(
    backend: SystemsBackend,
    request: { readonly image: string; readonly capture?: string; readonly partition?: ImageTarget },
): BootCheckRecord {
    const known = backend.captures().some(isAndroid);
    const capture =
        known || request.capture !== undefined
            ? storedCapture(backend, request.capture, isAndroid)
            : undefined;
    const { image, findings } = checkBoot(request.image, capture, request.partition);
    return {
        ...(capture !== undefined && { capture_id: capture.id }),
        version: image.version,
        page_size: image.pageSize,
        kernel: { bytes: image.kernel.bytes, form: image.kernel.form },
        ramdisk_bytes: image.ramdiskBytes,
        command_line: printable(image.commandLine),
        device_trees: image.trees.map((tree) => ({
            model: printable(texts(tree, 'model')[0] ?? ''),
            compatible: texts(tree, 'compatible').map(printable),
        })),
        findings: findings.map(({ kind, text }) => ({ kind, text: printable(text) })),
        may_start: findings.every(({ kind }) => kind !== 'stop'),
    };
}

export interface BootForRecoveryRequest {
    readonly boot: string;
    readonly dtbo: string;
    readonly to: string;
    /** The capture that knows the size of the partition; default the newest one with a recovery. */
    readonly capture?: string | undefined;
    /** The size itself, for a phone without a capture. */
    readonly bytes?: number | undefined;
}

export interface BootForRecoveryRecord {
    /** The new image. */
    readonly file: string;
    readonly sha256: string;
    /** The size of the recovery partition it is made for. */
    readonly bytes: number;
    readonly capture_id?: string;
    readonly codename?: string;
    /** How many overlays it brings. */
    readonly overlays: number;
    readonly findings: readonly BootFinding[];
    readonly notes: readonly string[];
}

const recoveryBytes = ({ capture }: StoredCapture): number | undefined =>
    capture.images.find(({ partition }) => /^recovery(?:_[ab])?$/.test(partition))?.bytes;

/** Makes an image for the recovery partition out of a boot image and a dtbo. Touches no phone. */
export async function systemBootForRecovery(
    backend: SystemsBackend,
    { boot, dtbo, to, capture: id, bytes: given }: BootForRecoveryRequest,
): Promise<BootForRecoveryRecord> {
    if (id !== undefined && given !== undefined) {
        throw new UsageError(_('give either a capture or the size of the partition'));
    }
    const hasRecovery = (one: StoredCapture): boolean => isAndroid(one) && recoveryBytes(one) !== undefined;
    const known = given === undefined && (id !== undefined || backend.captures().some(hasRecovery));
    const capture = known ? storedCapture(backend, id, hasRecovery) : undefined;
    const bytes = given ?? (capture && recoveryBytes(capture));
    if (bytes === undefined) {
        throw new UsageError(
            _(
                'the image has to be as large as the recovery partition, and no capture knows its size; make one with system-capture or give --size',
            ),
        );
    }
    const { path, overlays, fits } = writeRecoveryImage({ boot, dtbo, to, bytes });
    return {
        file: path,
        sha256: await sha256Of(path),
        bytes,
        ...(capture !== undefined && { capture_id: capture.id, codename: capture.capture.codename }),
        overlays,
        findings: checkBoot(path, capture, 'recovery').findings,
        notes: [
            ...(fits
                ? []
                : [
                      _(
                          'No overlay of this dtbo fits a device tree of the boot image. Take both files from the same version of one system.',
                      ),
                  ]),
            _(
                'Nothing was written to a phone. The image takes the place of the recovery, so keep the image of the recovery to put it back. An update of a system can write its own recovery over it.',
            ),
        ],
    };
}

/** Checks the image for the phone on the cable. Ends here when it cannot start. */
export async function systemTryPlan(
    backend: SystemsBackend,
    request: {
        readonly image: string;
        readonly port?: string | undefined;
        readonly seconds?: number | undefined;
    },
): Promise<TryPlan> {
    // Before the question, not after the yes.
    if (request.seconds !== undefined) requireTrySeconds(request.seconds);
    const phone = await choosePhone(backend, request.port);
    return backend.planTry(modelOf(phone), phone, request.image);
}

/** The answer for a client that cannot show the question. */
export interface TryPlanRecord {
    readonly dry_run: true;
    readonly port: string;
    readonly codename: string;
    readonly capture_id: string;
    readonly findings: readonly BootFinding[];
    readonly question: string;
    readonly consequences: readonly string[];
    /** What the real run needs after the yes. */
    readonly confirm: string;
}

export function tryPlanRecord(plan: TryPlan): TryPlanRecord {
    const { title, consequences } = tryQuestion(plan);
    return {
        dry_run: true,
        port: plan.port,
        codename: plan.model.codename,
        capture_id: plan.capture,
        findings: plan.findings,
        question: title,
        consequences,
        confirm: tryConfirmation(plan),
    };
}

export interface TryLogRecord {
    readonly codename: string;
    /** The paths of the kept log. */
    readonly logs: readonly string[];
    readonly notes: readonly string[];
    /** The directory on this computer; missing when there was nothing to keep. */
    readonly path?: string;
}

export interface TryRecord extends TryLogRecord {
    readonly dry_run: false;
    readonly try_id: string;
    readonly capture_id: string;
    readonly image: string;
    readonly sha256: string;
    readonly result: BootTry['result'];
    /** The words of a bootloader that refused. */
    readonly said?: string;
    readonly seconds: number;
    readonly usb: readonly UsbEvent[];
    readonly findings: readonly BootFinding[];
}

const logRecord = ({ path, record }: StoredTry<BootTry | FetchedLog>): TryLogRecord => ({
    codename: record.codename,
    logs: record.logs.map((name) => `${path ?? ''}/${name}`),
    notes: record.notes,
    ...(path !== undefined && { path }),
});

/** One change in the socket as a line for a person. */
export const usbEventText = ({ seconds, id, product }: UsbEvent): string =>
    `${seconds.toFixed(1).padStart(6)} s  ${id === undefined ? _('left the USB port') : [id, product].filter(Boolean).join('  ')}`;

function tryEventText(event: TryEvent): string {
    switch (event.kind) {
        case 'bootloader':
            return _('Restarting the phone into its bootloader');
        case 'start':
            return _('Starting the image from memory');
        case 'usb':
            return usbEventText(event.event);
        case 'log':
            return _('Android is back; fetching the kept log of the kernel');
    }
}

/** Starts the image of a plan the person has agreed to, and says what happened. */
export async function systemTry(
    backend: SystemsBackend,
    plan: TryPlan,
    { confirm, seconds }: { readonly confirm?: string | undefined; readonly seconds?: number | undefined },
    say?: (line: string) => void,
): Promise<TryRecord> {
    const stored = await backend.tryBoot(plan, {
        confirm,
        seconds,
        onEvent: (event) => say?.(tryEventText(event)),
    });
    const { image, sha256, capture, result, said, seconds: watched, usb, findings } = stored.record;
    return {
        dry_run: false,
        try_id: stored.id,
        result,
        ...(said !== undefined && { said }),
        ...logRecord(stored),
        image,
        sha256,
        capture_id: capture,
        seconds: watched,
        usb,
        findings,
    };
}

/** Only fetches the kept log, from a phone that runs Android now. */
export async function systemTryLog(
    backend: SystemsBackend,
    request: { readonly port?: string | undefined },
): Promise<TryLogRecord> {
    const { port } = await choosePhone(backend, request.port);
    return logRecord(await backend.keptLog(port));
}

/** Checks the package and the recovery for the phone on the cable. Ends here when they do not fit. */
export async function systemZipPlan(
    backend: SystemsBackend,
    { port, ...request }: PackageRequest & { readonly port?: string | undefined },
): Promise<PackagePlan> {
    const phone = await choosePhone(backend, port);
    return backend.planPackage(modelOf(phone), phone, request);
}

/** The answer for a client that cannot show the question. */
export interface ZipPlanRecord {
    readonly dry_run: true;
    readonly port: string;
    readonly codename: string;
    readonly sha256: string;
    /** False: nothing vouches for the file. */
    readonly checked: boolean;
    readonly erases: readonly string[];
    readonly question: string;
    readonly consequences: readonly string[];
    /** What the real run needs after the yes. */
    readonly confirm: string;
}

export function zipPlanRecord(plan: PackagePlan): ZipPlanRecord {
    const { title, consequences } = packageQuestion(plan);
    return {
        dry_run: true,
        port: plan.port,
        codename: plan.model.codename,
        sha256: plan.sha256,
        checked: plan.checked,
        erases: plan.erases,
        question: title,
        consequences,
        confirm: packageConfirmation(plan),
    };
}

export interface ZipRecord {
    readonly dry_run: false;
    readonly codename: string;
    readonly file: string;
    readonly sha256: string;
    readonly checked: boolean;
    /** What the installer showed. */
    readonly lines: readonly string[];
    readonly notes: readonly string[];
}

function packageEventText({ kind }: PackageEvent): string {
    switch (kind) {
        case 'bootloader':
            return _('Restarting the phone into its bootloader');
        case 'open':
            return _('Starting the recovery from memory, open for this computer only');
        case 'save':
            return _('Saving the start images of both systems');
        case 'write':
            return _('Writing the start images of both systems, and reading them back');
        case 'resize':
            return _('Changing the size of the file system of Linux; this can take minutes');
        case 'table':
            return _('Writing the partition table, and reading both copies back');
        case 'format':
            return _('Making the file system for the shared folders');
        case 'run':
            return _('The file is on the phone and is the right one; its installer runs now');
        case 'restart':
            return _('Restarting the phone into its system');
    }
}

/** Installs the package of a plan the person has agreed to. */
export async function systemZip(
    backend: SystemsBackend,
    plan: PackagePlan,
    options: Omit<PackageOptions, 'onEvent'>,
    say?: (line: string) => void,
): Promise<ZipRecord> {
    const { lines } = await backend.installPackage(plan, {
        ...options,
        onEvent: (event) => say?.(packageEventText(event)),
    });
    return {
        dry_run: false,
        codename: plan.model.codename,
        file: plan.file.split('/').at(-1) ?? '',
        sha256: plan.sha256,
        checked: plan.checked,
        lines,
        notes: [
            plan.checked
                ? _(
                      'The recovery did not check the signature of the file. Its checksum was the one you gave.',
                  )
                : _('The recovery did not check the signature of the file, and nothing vouched for it.'),
            plan.stay
                ? _('The phone is in its recovery, which stays open for this computer until it restarts.')
                : _('The bench cannot see whether the system starts: look at the phone.'),
        ],
    };
}

/** Checks an update of the second Android. Does not touch the phone. */
export async function systemUpdateAndroidPlan(
    backend: SystemsBackend,
    { port, ...request }: AndroidUpdateRequest & { readonly port?: string | undefined },
): Promise<AndroidUpdatePlan> {
    const phone = await choosePhone(backend, port);
    return backend.planAndroidUpdate(modelOf(phone), phone, request);
}

/** The answer for a client that cannot show the question. */
export interface UpdateAndroidPlanRecord {
    readonly dry_run: true;
    readonly port: string;
    readonly codename: string;
    readonly sha256: string;
    /** False: nothing vouches for the zip. */
    readonly checked: boolean;
    /** The partitions the zip writes. */
    readonly writes: readonly string[];
    readonly question: string;
    readonly consequences: readonly string[];
    /** What the real run needs after the yes. */
    readonly confirm: string;
}

export function updateAndroidPlanRecord(plan: AndroidUpdatePlan): UpdateAndroidPlanRecord {
    const { title, consequences } = androidUpdateQuestion(plan);
    return {
        dry_run: true,
        port: plan.port,
        codename: plan.model.codename,
        sha256: plan.sha256,
        checked: plan.checked,
        writes: plan.writes,
        question: title,
        consequences,
        confirm: androidUpdateConfirmation(plan),
    };
}

export interface UpdateAndroidRecord extends Omit<ZipRecord, 'lines'> {
    readonly writes: readonly string[];
    /** The start image of the Linux, on this computer. */
    readonly saved_boot: string;
    readonly lines: readonly string[];
}

/** Runs the update the person has agreed to. */
export async function systemUpdateAndroid(
    backend: SystemsBackend,
    plan: AndroidUpdatePlan,
    options: Omit<PackageOptions, 'onEvent'>,
    say?: (line: string) => void,
): Promise<UpdateAndroidRecord> {
    const { lines, boot } = await backend.updateAndroid(plan, {
        ...options,
        onEvent: (event) => say?.(packageEventText(event)),
    });
    return {
        dry_run: false,
        codename: plan.model.codename,
        file: plan.file.split('/').at(-1) ?? '',
        sha256: plan.sha256,
        checked: plan.checked,
        writes: plan.writes,
        saved_boot: boot,
        lines,
        notes: [
            _('The start images of both systems are on the phone; the bench read them back.'),
            _(
                'The bench cannot see whether Android starts: restart the phone to recovery and look. After a new main version of LineageOS, install the files for the shared folders again.',
            ),
        ],
    };
}

/** Which folders the two systems of the phone on the cable share. */
export interface SharedFoldersRecord extends SharedFoldersState {
    /** True when this run changed the phone. */
    readonly changed: boolean;
    readonly port: string;
    readonly codename: string;
    readonly notes: readonly string[];
}

/** Reads the choice from a phone that gives root. */
export async function systemSharedFolders(
    backend: SystemsBackend,
    request: { readonly port?: string | undefined },
): Promise<SharedFoldersRecord> {
    const phone = await choosePhone(backend, request.port);
    const { port } = phone;
    const state = await backend.sharedFolders(port);
    return { changed: false, port, codename: modelOf(phone).codename, ...state, notes: [] };
}

/** The room for the partition of the shared folders, and with a size what a cut would make. */
export interface SharedPartitionRecord extends SharedPartitionState {
    /** Always false: the bench only shows the plan so far. */
    readonly changed: false;
    readonly port: string;
    readonly codename: string;
    readonly notes: readonly string[];
}

const untriedNote = (codename: string): readonly string[] =>
    partitionTried(codename)
        ? []
        : [_('Nobody has made such a partition on this model yet, as far as the bench knows.')];

/** Reads the partition table of a phone that gives root. Changes nothing. */
export async function systemSharedPartition(
    backend: SystemsBackend,
    request: { readonly port?: string | undefined; readonly bytes?: number | undefined },
): Promise<SharedPartitionRecord> {
    const phone = await choosePhone(backend, request.port);
    const { port } = phone;
    const { codename } = modelOf(phone);
    const state = await backend.sharedPartition(port, request.bytes);
    return {
        changed: false,
        port,
        codename,
        ...state,
        notes: [
            ...(state.room !== undefined && state.room.minimum === undefined
                ? [
                      _(
                          'The phone did not say how small Linux can get. The numbers rest on what it uses, and the real limit can be higher.',
                      ),
                  ]
                : []),
            ...untriedNote(codename),
            _('This only shows how it is and would be; nothing was changed.'),
        ],
    };
}

/** What taking the partition away would do. */
export interface PartitionWayBackRecord extends PartitionWayBack {
    /** Always false: `systemChangePartition` does it. */
    readonly changed: false;
    readonly port: string;
    readonly codename: string;
    readonly consequences: readonly string[];
    readonly notes: readonly string[];
}

/** Reads the way back of a phone that gives root. Changes nothing, and needs no recovery image. */
export async function systemPartitionWayBack(
    backend: SystemsBackend,
    request: { readonly port?: string | undefined },
): Promise<PartitionWayBackRecord> {
    const phone = await choosePhone(backend, request.port);
    const { port } = phone;
    const { codename } = modelOf(phone);
    const back = await backend.partitionWayBack(codename, port);
    return {
        changed: false,
        port,
        codename,
        ...back,
        consequences: wayBackTexts(back),
        notes: [...untriedNote(codename), _('This only shows how it is and would be; nothing was changed.')],
    };
}

/** Reads the phone for a change of the partition `shared`. Changes nothing. */
export async function systemPartitionPlan(
    backend: SystemsBackend,
    { port, ...request }: PartitionChangeRequest & { readonly port?: string | undefined },
): Promise<PartitionChangePlan> {
    const phone = await choosePhone(backend, port);
    return backend.planPartitionChange(modelOf(phone), phone, request);
}

/** The answer for a client that cannot show the question. */
export interface PartitionPlanRecord {
    readonly dry_run: true;
    readonly port: string;
    readonly codename: string;
    readonly change: PartitionChangePlan['change'];
    /** Both partitions as they will be; without `shared` when that goes. */
    readonly partitions: readonly PlannedPartition[];
    readonly question: string;
    readonly consequences: readonly string[];
    /** Of the new partition. The real run needs it too, to make the same table. */
    readonly guid: string;
    /** What the real run needs after the yes. */
    readonly confirm: string;
}

const partitionsAfter = ({ change, linux, shared }: PartitionChangePlan): readonly PlannedPartition[] =>
    change === 'make' && shared !== undefined ? [linux, shared] : [linux];

export function partitionPlanRecord(plan: PartitionChangePlan): PartitionPlanRecord {
    const { title, consequences } = partitionQuestion(plan);
    return {
        dry_run: true,
        port: plan.port,
        codename: plan.model.codename,
        change: plan.change,
        partitions: partitionsAfter(plan),
        question: title,
        consequences,
        guid: plan.guid,
        confirm: partitionConfirmation(plan),
    };
}

export interface PartitionRecord {
    readonly dry_run: false;
    readonly port: string;
    readonly codename: string;
    readonly change: PartitionChangePlan['change'];
    readonly partitions: readonly PlannedPartition[];
    /** Where both tables lie on this computer. */
    readonly saved_table?: string;
    readonly notes: readonly string[];
}

/** Makes the change the person has agreed to. */
export async function systemChangePartition(
    backend: SystemsBackend,
    plan: PartitionChangePlan,
    options: Omit<PackageOptions, 'onEvent'>,
    say?: (line: string) => void,
): Promise<PartitionRecord> {
    const { saved } = await backend.changePartition(plan, {
        ...options,
        onEvent: (event) =>
            say?.(event.kind === 'run' ? _('Checking the file system of Linux') : packageEventText(event)),
    });
    return {
        dry_run: false,
        port: plan.port,
        codename: plan.model.codename,
        change: plan.change,
        partitions: partitionsAfter(plan),
        ...(saved !== undefined && { saved_table: saved }),
        notes: [
            plan.change === 'make'
                ? _('No folder is shared yet: choose them with system-shared-folders.')
                : _('Both systems use folders of their own again when they start the next time.'),
            _('The bench cannot see whether the system starts: look at the phone.'),
        ],
    };
}

/** Checks a new choice and its files. Does not touch the phone. */
export async function systemSharedFoldersPlan(
    backend: SystemsBackend,
    { port, ...request }: SharedFoldersRequest & { readonly port?: string | undefined },
): Promise<SharedFoldersPlan> {
    const phone = await choosePhone(backend, port);
    return backend.planSharedFolders(modelOf(phone), phone, request);
}

/** The answer for a client that cannot show the question. */
export interface SharedFoldersPlanRecord {
    readonly dry_run: true;
    readonly port: string;
    readonly codename: string;
    readonly folders: readonly SharedFolder[];
    /** The run also installs or renews the files in Android's system. */
    readonly android_side: boolean;
    readonly question: string;
    readonly consequences: readonly string[];
    /** What the real run needs after the yes. */
    readonly confirm: string;
}

export function sharedFoldersPlanRecord(plan: SharedFoldersPlan): SharedFoldersPlanRecord {
    const { title, consequences } = sharedFoldersQuestion(plan);
    return {
        dry_run: true,
        port: plan.port,
        codename: plan.model.codename,
        folders: plan.folders,
        android_side: plan.rom !== undefined,
        question: title,
        consequences,
        confirm: sharedFoldersConfirmation(plan),
    };
}

/** Writes the choice the person has agreed to. */
export async function systemShareFolders(
    backend: SystemsBackend,
    plan: SharedFoldersPlan,
    options: Omit<PackageOptions, 'onEvent'>,
    say?: (line: string) => void,
): Promise<SharedFoldersRecord> {
    const state = await backend.shareFolders(plan, {
        ...options,
        onEvent: (event) =>
            say?.(event.kind === 'run' ? _('Changing the shared folders') : packageEventText(event)),
    });
    return {
        changed: true,
        port: plan.port,
        codename: plan.model.codename,
        ...state,
        notes: [
            _('Each of the two systems reads the choice when it starts the next time.'),
            ...(plan.rom === undefined
                ? [
                      _(
                          'Only the choice was written. Whether Android has the files of the bench shows when it runs with "Rooted debugging".',
                      ),
                  ]
                : []),
        ],
    };
}

export interface CompareRequest {
    /** The ids; without them the two newest captures of one model, the older one first. */
    readonly first?: string;
    readonly second?: string;
    /** Only files for this purpose. */
    readonly area?: string;
    /** Only files with this in their path. */
    readonly path?: string;
    /** Name each file also without `area` and `path`. */
    readonly list?: boolean;
}

export interface CompareSide {
    readonly capture_id: string;
    readonly codename: string;
    readonly system: string;
}

export interface CompareRecord {
    readonly first: CompareSide;
    readonly second: CompareSide;
    readonly images: readonly ImageComparison[];
    readonly drivers: readonly {
        readonly partition: string;
        readonly same: number;
        /** For each purpose, how many files differ and in which way. */
        readonly areas: Readonly<
            Partial<Record<DriverArea, Partial<Record<FileDifference['change'], number>>>>
        >;
        /** The files asked for. */
        readonly files: readonly FileDifference[];
    }[];
    readonly missing: readonly { readonly name: string; readonly error: string }[];
}

const compareSide = ({ id, capture }: StoredCapture): CompareSide => ({
    capture_id: id,
    codename: capture.codename,
    system: capture.system.replace(/\p{Cc}/gu, '?'),
});

/** The two captures to compare, the older one first when nobody chose. */
function capturePair(
    backend: SystemsBackend,
    { first, second }: CompareRequest,
): [StoredCapture, StoredCapture] {
    if (first !== undefined && second !== undefined) {
        if (first === second) throw new UsageError(_('choose two captures that are not the same'));
        return [storedCapture(backend, first), storedCapture(backend, second)];
    }
    const captures = backend.captures().filter(({ capture }) => capture.kind !== 'linux');
    const newest = first === undefined ? captures[0] : storedCapture(backend, first);
    const other = captures.find(
        (one) => one.id !== newest?.id && one.capture.codename === newest?.capture.codename,
    );
    if (newest === undefined || other === undefined) {
        throw new UsageError(_('there are no two captures of one phone; make them with system-capture'));
    }
    return first === undefined ? [other, newest] : [newest, other];
}

/** What differs between the drivers of two captures. */
export async function systemCompare(
    backend: SystemsBackend,
    request: CompareRequest,
): Promise<CompareRecord> {
    const [first, second] = capturePair(backend, request);
    const { images, drivers, missing } = await compareCaptures(first, second);
    const { area, path, list = area !== undefined || path !== undefined } = request;
    const wanted = (file: FileDifference): boolean =>
        list &&
        (area === undefined || file.area === area) &&
        (path === undefined || file.path.includes(path));
    return {
        first: compareSide(first),
        second: compareSide(second),
        images,
        drivers: drivers.map(({ partition, same, differences }) => {
            const areas: Partial<Record<DriverArea, Partial<Record<FileDifference['change'], number>>>> = {};
            for (const one of differences) {
                const counts = (areas[one.area] ??= {});
                counts[one.change] = (counts[one.change] ?? 0) + 1;
            }
            return { partition, same, areas, files: differences.filter(wanted) };
        }),
        missing,
    };
}

function captureRecord({ id, path, capture }: StoredCapture): Omit<PhoneCaptureRecord, 'notes'> {
    const { codename, system, root, images, files, facts, missing } = capture;
    return {
        capture_id: id,
        codename,
        path,
        system,
        root,
        images: images.map(({ partition, kind, bytes }) => ({ partition, kind, bytes })),
        ...(files !== undefined && { files: { name: files.name, bytes: files.bytes } }),
        facts,
        missing,
    };
}

/** The phone at a port, or the only one there is. */
async function choosePhone(backend: SystemsBackend, port: string | undefined): Promise<DetectedPhone> {
    const phones = await backend.phones();
    if (port !== undefined) {
        const phone = phones.find((one) => one.port === port);
        if (phone === undefined) {
            throw new UsageError(fmt(_('there is no phone at the USB port {port}'), { port }));
        }
        return phone;
    }
    const [phone, ...others] = phones;
    if (phone === undefined) throw new InstallError(_('there is no phone on the cable'));
    if (others.length > 0) {
        throw new UsageError(
            fmt(_('several phones are attached; choose one with its port: {ports}'), {
                ports: phones.map((one) => one.port).join(', '),
            }),
        );
    }
    return phone;
}

function modelOf({ match, facts, problem }: DetectedPhone): PhoneModel {
    if (match.kind === 'exact') return match.model;
    if (problem !== undefined) throw new InstallError(problem);
    if (facts.link === 'fastboot' || facts.link === 'fastbootd') throw new InstallError(recognitionHint());
    if (match.kind === 'ambiguous') {
        throw new InstallError(
            fmt(_('the phone fits several models: {models}. The bench does not guess.'), {
                models: match.models.map(({ codename }) => codename).join(', '),
            }),
        );
    }
    throw new InstallError(
        fmt(
            _('the bench does not know this phone (it says: {names}). system-offers also takes a codename.'),
            { names: facts.names.join(', ') || '-' },
        ),
    );
}

export interface EvidenceRecord {
    readonly kind: Evidence['kind'];
    readonly name: string;
    readonly hint: string;
}

const evidenceRecord = (evidence: Evidence): EvidenceRecord => ({
    kind: evidence.kind,
    name: evidenceName(evidence),
    hint: evidenceHint(evidence),
});

export interface OfferRecord {
    readonly system: string;
    readonly name: string;
    readonly summary: string;
    readonly support: Offer['support'];
    readonly evidence: EvidenceRecord;
    readonly notes: readonly string[];
    readonly url: string;
    readonly installer?: { readonly name: string; readonly url: string };
    readonly releases: readonly {
        readonly version: string;
        readonly channel: string;
        readonly variant?: string;
        readonly date: string;
    }[];
}

const offerRecord = ({ system, support, evidence, notes, url, releases }: Offer): OfferRecord => ({
    system: system.id,
    name: system.name,
    summary: system.summary(),
    support,
    evidence: evidenceRecord(evidence),
    notes,
    url,
    ...(system.installer !== undefined && { installer: system.installer }),
    releases: releases.map(({ version, channel, variant, date }) => ({
        version,
        channel,
        ...(variant !== undefined && { variant }),
        date,
    })),
});

export interface OffersRecord {
    readonly phone: string;
    readonly codename: string;
    readonly offers: readonly OfferRecord[];
    readonly problems: readonly { readonly system: string; readonly error: string }[];
}

/** The model with this codename, or the one on the cable. */
async function chooseModel(
    backend: SystemsBackend,
    models: readonly PhoneModel[],
    request: { readonly codename?: string; readonly port?: string },
): Promise<PhoneModel> {
    if (request.codename === undefined) return modelOf(await choosePhone(backend, request.port));
    const match = matchPhone({ names: [request.codename] }, models);
    if (match.kind === 'exact') return match.model;
    throw new UsageError(fmt(_('the bench knows no phone called {name}'), { name: request.codename }));
}

/** The offers for a codename, or for the phone on the cable. */
export async function systemOffers(
    backend: SystemsBackend,
    models: readonly PhoneModel[],
    request: { readonly codename?: string; readonly port?: string; readonly refresh?: boolean },
): Promise<OffersRecord> {
    const model = await chooseModel(backend, models, request);
    const { offers, problems } = await backend.offers(model, request.refresh);
    return { phone: phoneName(model), codename: model.codename, offers: offers.map(offerRecord), problems };
}

/** Which release to install, and on which phone. Without a version the first one of the system. */
export interface PlanRequest {
    readonly system: string;
    readonly port?: string;
    readonly version?: string;
    readonly channel?: string;
    readonly variant?: string;
}

const releaseName = ({ version, channel, variant }: Release): string =>
    [version, channel, variant].filter(Boolean).join(' ');

export interface ChosenPlan {
    readonly plan: InstallPlan;
    readonly port: string;
    /** Why the phone cannot take it as it is now. */
    readonly blocked?: string;
}

function blockedBy(plan: InstallPlan, { match, facts, problem }: DetectedPhone): string | undefined {
    if (problem !== undefined) return problem;
    try {
        requireReady(plan, match, facts);
        return undefined;
    } catch (error) {
        return messageOf(error);
    }
}

async function chooseOffer(backend: SystemsBackend, model: PhoneModel, wanted: string): Promise<Offer> {
    const { offers, problems } = await backend.offers(model);
    const offer = offers.find(({ system }) => system.id === wanted);
    if (offer === undefined) {
        const problem = problems.find(({ system }) => system === wanted);
        if (problem !== undefined) throw new InstallError(problem.error);
        throw new UsageError(
            fmt(_('{system} is not offered for the {phone}; there are: {systems}'), {
                system: wanted,
                phone: phoneName(model),
                systems: offers.map(({ system }) => system.id).join(', ') || '-',
            }),
        );
    }
    return offer;
}

function chooseRelease({ releases }: Offer, request: PlanRequest): Release {
    const release = releases.find((one) =>
        (['version', 'channel', 'variant'] as const).every(
            (key) => request[key] === undefined || request[key] === one[key],
        ),
    );
    if (release === undefined) {
        throw new UsageError(
            fmt(_('there is no such release; there are: {releases}'), {
                releases: releases.map(releaseName).join('; '),
            }),
        );
    }
    return release;
}

export async function choosePlan(backend: SystemsBackend, request: PlanRequest): Promise<ChosenPlan> {
    const phone = await choosePhone(backend, request.port);
    const model = modelOf(phone);
    const offer = await chooseOffer(backend, model, request.system);
    if (offer.support === 'guided') {
        throw new UsageError(
            fmt(_('the bench cannot install {system} on this phone itself; see {url}'), {
                system: offer.system.name,
                url: offer.url,
            }),
        );
    }
    const release = chooseRelease(offer, request);
    const plan = backend.plan(model, release, phone.facts);
    const blocked = blockedBy(plan, phone);
    return { plan, port: phone.port, ...(blocked !== undefined && { blocked }) };
}

export interface PlanRecord {
    readonly dry_run: true;
    /** Why the real run would refuse the phone as it is now. */
    readonly blocked?: string;
    readonly plan_id: string;
    readonly port: string;
    readonly phone: string;
    readonly codename: string;
    readonly system: string;
    readonly version: string;
    readonly channel: string;
    readonly variant?: string;
    readonly date: string;
    readonly evidence: EvidenceRecord;
    readonly steps: readonly string[];
    readonly erases: readonly string[];
    readonly warnings: readonly string[];
    readonly download_bytes?: number;
    /** What the real run needs as its confirmation. */
    readonly confirm: string;
}

export function planRecord({ plan, port, blocked }: ChosenPlan): PlanRecord {
    const { release, model } = plan;
    return {
        dry_run: true,
        ...(blocked !== undefined && { blocked }),
        plan_id: plan.id,
        port,
        phone: phoneName(model),
        codename: model.codename,
        system: release.system,
        version: release.version,
        channel: release.channel,
        ...(release.variant !== undefined && { variant: release.variant }),
        date: release.date,
        evidence: evidenceRecord(plan.evidence),
        steps: plan.steps.map(stepText),
        erases: plan.erases,
        warnings: plan.warnings,
        ...(plan.downloadBytes !== undefined && { download_bytes: plan.downloadBytes }),
        confirm: installConfirmation(plan, port),
    };
}

export interface RunRecord extends InstallRecord {
    readonly dry_run: false;
    /** For `system-report`. */
    readonly record_id: string;
    readonly next: string;
    readonly notes: readonly string[];
}

/** Runs a chosen plan. The caller has shown it to the person. */
export async function runPlan(
    backend: SystemsBackend,
    { plan, port }: ChosenPlan,
    options: Omit<InstallOptions, 'port'>,
): Promise<RunRecord> {
    const { id, record } = await backend.install(plan, { ...options, port });
    return {
        dry_run: false,
        record_id: id,
        ...record,
        notes:
            record.recovery === undefined
                ? []
                : [
                      recoveryNote(record.recovery.opened),
                      ...(record.recovery.opened ? [] : [record.recovery.reason]),
                  ],
        next:
            record.result === 'done'
                ? _(
                      'All steps ran. The bench cannot see whether the system starts: look at the phone. The first start can take some minutes. Then tell others with system-report.',
                  )
                : _('The run ended with an error. system-report makes a report of it that helps others.'),
    };
}

/** Turns events into lines for a person; a download is a line per ten percent. */
export function eventLines(stepCount: number, say: (line: string) => void): (event: InstallEvent) => void {
    let shown = '';
    const place = (index: number) => ({ number: index + 1, count: stepCount });
    return (event) => {
        switch (event.kind) {
            case 'download': {
                const { file, received, total } = event;
                const tenth =
                    total === undefined
                        ? `${Math.floor(received / 100e6) * 100} MB`
                        : `${total === 0 ? 100 : Math.floor((received / total) * 10) * 10}%`;
                const line = fmt(_('Downloading {file}: {progress}'), { file, progress: tenth });
                if (line !== shown) say(line);
                shown = line;
                return;
            }
            case 'verify':
                say(fmt(_('Checking {file}'), { file: event.file }));
                return;
            case 'unpack':
                say(fmt(_('Unpacking {file}'), { file: event.file }));
                return;
            case 'backup': {
                const { partition } = event;
                say(fmt(_('Saving {partition}, which exists only in this phone'), { partition }));
                return;
            }
            case 'backup-done':
                say(
                    event.path === undefined
                        ? fmt(_('No backup of the data of this phone: {reason}'), {
                              reason: event.problem ?? '',
                          })
                        : fmt(_('The data of this phone is saved in {path}'), { path: event.path }),
                );
                return;
            case 'ready':
                say(_('Everything is downloaded and checked.'));
                return;
            case 'step':
                say(fmt(_('Step {number} of {count}: {text}'), { ...place(event.index), text: event.text }));
                return;
            case 'person':
                say(
                    fmt(
                        event.waits
                            ? _('Your turn: {text} (the run goes on by itself)')
                            : _('Your turn: {text} (step {number}; say when it is done)'),
                        { ...place(event.index), text: event.text },
                    ),
                );
                return;
            case 'step-done':
                say(fmt(_('Step {number} of {count} is done'), place(event.index)));
        }
    };
}

export interface ReportRequest {
    /** The id of a record; without it the newest one. */
    readonly record?: string;
    readonly outcome: string;
    readonly comment?: string;
    readonly works?: readonly string[];
    readonly broken?: readonly string[];
}

export interface ReportRecord {
    readonly record_id: string;
    readonly title: string;
    readonly text: string;
    /** Opens a new issue with the text in it; the person sends it there. */
    readonly url: string;
    readonly sent: false;
}

export const OUTCOMES = ['worked', 'partly', 'failed'] as const;

export function systemReport(backend: SystemsBackend, request: ReportRequest): ReportRecord {
    const outcome = OUTCOMES.find((one) => one === request.outcome);
    if (outcome === undefined) {
        throw new UsageError(fmt(_('outcome is one of {outcomes}'), { outcomes: OUTCOMES.join(', ') }));
    }
    const checks: Partial<Record<FeedbackCheck, boolean>> = {};
    for (const [names, works] of [
        [request.works ?? [], true],
        [request.broken ?? [], false],
    ] as const) {
        for (const name of names) {
            const check = FEEDBACK_CHECKS.find((one) => one === name);
            if (check === undefined || checks[check] === !works) {
                throw new UsageError(
                    fmt(_('name each of these once: {checks}'), { checks: FEEDBACK_CHECKS.join(', ') }),
                );
            }
            checks[check] = works;
        }
    }
    const records = backend.records();
    const stored =
        request.record === undefined ? records[0] : records.find(({ id }) => id === request.record);
    if (stored === undefined) {
        throw new InstallError(
            fmt(_('there is no such record; there are: {records}'), {
                records: records.map(({ id }) => id).join(', ') || '-',
            }),
        );
    }
    const feedback: Feedback = { outcome, checks, comment: request.comment ?? '' };
    const title = reportTitle(stored.record, feedback);
    const text = reportText(stored.record, feedback, stored.secrets);
    return { record_id: stored.id, title, text, url: reportUrl(title, text), sent: false };
}
