// The systems a phone can get: `system-phones`, `system-offers`, `system-plan`,
// `system-install`, `system-report`.

import GLib from 'gi://GLib';
import type { CommandModule } from 'yargs';

import {
    BenchError,
    IMAGE_TARGETS,
    DRIVER_AREAS,
    FEEDBACK_CHECKS,
    InstallError,
    PHONE_MODELS,
    UsageError,
    _,
    fmt,
    installConfirmation,
    installQuestion,
    packageConfirmation,
    packageQuestion,
    androidUpdateConfirmation,
    androidUpdateQuestion,
    chosenFolders,
    folderNames,
    sharedFoldersConfirmation,
    sharedFoldersQuestion,
    partitionSizeText,
    partitionConfirmation,
    partitionQuestion,
    partitionSize,
    SHARED_FOLDERS,
    tryConfirmation,
    tryQuestion,
} from '@phone-bench/core';
import type { FileDifference, PortItem, PortState, Purpose } from '@phone-bench/core';
import {
    OUTCOMES,
    choosePlan,
    eventLines,
    isInteractive,
    planRecord,
    readAnswer,
    realSystems,
    runPlan,
    runProgram,
    systemBackup,
    systemBootCheck,
    systemCapture,
    systemCaptureRelease,
    systemCompare,
    systemBootForRecovery,
    systemFiles,
    systemHardware,
    systemOffers,
    systemPhones,
    systemCaptureLinux,
    systemPortState,
    systemReport,
    systemTry,
    systemTryLog,
    systemTryPlan,
    systemShareFolders,
    systemUpdateAndroid,
    systemUpdateAndroidPlan,
    systemSharedFolders,
    systemSharedFoldersPlan,
    systemSharedPartition,
    systemPartitionPlan,
    systemPartitionWayBack,
    systemChangePartition,
    systemZip,
    systemZipPlan,
    TRY_SECONDS,
    usbEventText,
} from '@phone-bench/host';
import type {
    BackupRecord,
    BootForRecoveryRecord,
    BootCheckRecord,
    PhoneCaptureRecord,
    ChosenPlan,
    CompareRecord,
    EvidenceRecord,
    FilesRecord,
    OffersRecord,
    PhoneRecord,
    PlanRecord,
    PortStateRecord,
    ReportRecord,
    RunRecord,
    TryLogRecord,
    TryRecord,
    SharedFoldersRecord,
    SharedPartitionRecord,
    PartitionRecord,
    PartitionWayBackRecord,
    UpdateAndroidRecord,
    ZipRecord,
} from '@phone-bench/host';

import { requireYes } from '../ask.js';
import { command, emit, jsonOption } from '../command.js';
import { EXIT } from '../exit.js';

function changeText(change: FileDifference['change'], first: string, second: string): string {
    if (change === 'changed') return _('changed');
    if (change === 'unread') return _('same size, content not readable');
    return fmt(_('only in {capture}'), { capture: change === 'only first' ? first : second });
}

export function comparisonLines({ first, second, images, drivers, missing }: CompareRecord): string {
    const say = (change: FileDifference['change']): string => changeText(change, 'A', 'B');
    const byResult = new Map<string, string[]>();
    for (const { partition, result } of images) {
        const name = result === 'same' ? _('the same') : say(result);
        byResult.set(name, [...(byResult.get(name) ?? []), partition]);
    }
    return [
        `A  ${first.system}  (${first.capture_id})`,
        `B  ${second.system}  (${second.capture_id})`,
        '',
        _('Images'),
        ...[...byResult].map(([name, partitions]) => `    ${name}: ${partitions.join(', ')}`),
        ...drivers.flatMap(({ partition, same, areas, files }) => [
            '',
            `${partition}: ${fmt(_('{count} files are the same'), { count: same })}`,
            ...Object.entries(areas).map(
                ([area, counts]) =>
                    `    ${area}: ${Object.entries(counts)
                        .map(([change, count]) => `${count} ${say(change as FileDifference['change'])}`)
                        .join(', ')}`,
            ),
            ...files.map(({ path, change }) => `        ${say(change)}  ${path}`),
        ]),
        ...missing.map(({ name, error }) => `${name}: ${error}`),
    ].join('\n');
}

/** More than a screen holds helps nobody; `--json` and the copy have them all. */
const MOST_LINES = 200;

export function filesText({ files, missing, bytes, copied_to: to, notes }: FilesRecord): string {
    const size = (one: number): string => `${(one / 1e6).toFixed(1).padStart(7)} MB`;
    return [
        ...files
            .slice(0, MOST_LINES)
            .map(
                ({ partition, path, bytes: one, link }) =>
                    `${size(one)}  ${partition}/${path}${link === undefined ? '' : ` -> ${link}`}`,
            ),
        ...(files.length > MOST_LINES
            ? [fmt(_('… and {count} more'), { count: files.length - MOST_LINES })]
            : []),
        ...missing.map(({ name, error }) => `${name}: ${error}`),
        '',
        fmt(_('{count} files, {size}'), { count: files.length, size: size(bytes).trim() }),
        ...(to === undefined ? [] : [fmt(_('The files are in {path}'), { path: to })]),
        ...notes,
    ].join('\n');
}

const MARKS = { good: '  +', look: '  ?', stop: '  !' };

export function bootForRecoveryText(record: BootForRecoveryRecord): string {
    const { file, sha256, bytes, codename, overlays, findings, notes } = record;
    return [
        fmt(_('Image for the recovery partition: {path}'), { path: file }),
        `    SHA-256 ${sha256}`,
        codename === undefined
            ? fmt(_('{count} overlays inside, made for a partition of {bytes} bytes'), {
                  count: overlays,
                  bytes,
              })
            : fmt(_('{count} overlays inside, made for the partition of the {codename} ({bytes} bytes)'), {
                  count: overlays,
                  codename,
                  bytes,
              }),
        ...findings.map(({ kind, text }) => `${MARKS[kind]} ${text}`),
        ...notes,
    ].join('\n');
}

export function bootCheckText(record: BootCheckRecord): string {
    const { version, kernel, device_trees: trees, command_line: line, findings, may_start: may } = record;
    const size = (bytes: number): string => `${(bytes / 1e6).toFixed(1)} MB`;
    return [
        fmt(_('Boot image version {version}, kernel {form} {kernel}, ramdisk {ramdisk}'), {
            version,
            form: kernel.form,
            kernel: size(kernel.bytes),
            ramdisk: size(record.ramdisk_bytes),
        }),
        ...trees.map(({ model, compatible }) => `    ${model}  (${compatible.join(', ')})`),
        `    ${line}`,
        '',
        record.capture_id === undefined
            ? _('There is no capture of this phone to compare it with; system-capture makes one.')
            : fmt(_('Compared with the capture {capture}'), { capture: record.capture_id }),
        ...findings.map(({ kind, text }) => `${MARKS[kind]} ${text}`),
        '',
        may
            ? _('Nothing here keeps the phone from starting it. Whether it starts, only the phone can say.')
            : _('This image will not start on this phone.'),
    ].join('\n');
}

const PURPOSE_NAMES: Readonly<Record<Purpose, () => string>> = {
    display: () => _('Display'),
    touch: () => _('Touch'),
    sound: () => _('Sound'),
    sensors: () => _('Sensors'),
    cameras: () => _('Cameras'),
    radio: () => _('Radio'),
    power: () => _('Power'),
    storage: () => _('Storage'),
    other: () => _('Other'),
};
const STATE_NAMES: Readonly<Record<PortState, () => string>> = {
    driven: () => _('a driver took it'),
    'no driver': () => _('in the device tree, but no driver took it'),
    disabled: () => _('in the device tree, but switched off'),
    absent: () => _('not in the device tree'),
    unsure: () => _('not sure'),
};
const REASONS: Readonly<Record<NonNullable<PortItem['why']>, () => string>> = {
    'several fit': () => _('several chips of Linux fit it'),
    'no place': () => _('Android does not say where it is, and no name in Linux fits'),
    'no list': () => _('the capture of Linux has no device tree to look in'),
    'behind a processor': () =>
        _('Android reads it through a processor of its own, and Linux lists no sensor by that name'),
    panel: () => _('the two systems name a panel differently; compare it by hand'),
    cameras: () => _('Android only says how many there are'),
};
const STATE_MARKS: Readonly<Record<PortState, string>> = {
    driven: '+',
    'no driver': '!',
    disabled: '!',
    absent: '-',
    unsure: '?',
};

function portItemLine({ name, place, state, linux, matched_by, waits, why, mainline }: PortItem): string {
    const details = [
        STATE_NAMES[state](),
        linux?.driver ?? '',
        linux !== undefined && linux.name !== name
            ? fmt(_('Linux calls it {name}'), { name: linux.name })
            : '',
        matched_by === 'name' ? _('found by its name') : '',
        why === undefined ? '' : REASONS[why](),
        waits === undefined ? '' : fmt(_('its driver waits: {reason}'), { reason: waits }),
        mainline === undefined
            ? ''
            : fmt(
                  mainline.match === 'same'
                      ? _('mainline has the driver {driver}')
                      : _('mainline has a similar one: {driver}'),
                  { driver: mainline.driver },
              ),
    ].filter(Boolean);
    return `  ${STATE_MARKS[state]} ${name}${place === undefined ? '' : ` (${place})`}: ${details.join('; ')}`;
}

export function portStateText(record: PortStateRecord): string {
    const { codename, linux, android, items, counts, deferred, firmware, stopped } = record;
    const purposes = [...new Set(items.map(({ purpose }) => purpose))];
    /** A list that is missing is not an empty one. */
    const failures = (title: string, rows: readonly string[] | undefined): string[] => [
        '',
        title,
        ...(rows === undefined
            ? [`  ? ${_('not known: the capture could not read it')}`]
            : rows.length === 0
              ? [`  + ${_('none')}`]
              : rows.map((row) => `  ! ${row}`)),
    ];
    return [
        fmt(_('Linux on the {codename}: what it does with the chips Android uses'), { codename }),
        `  Linux    ${linux.system}  (${linux.capture_id})`,
        `  Android  ${android.system}  (${android.capture_id})`,
        '',
        ...(['driven', 'no driver', 'disabled', 'absent', 'unsure'] as const).map(
            (state) =>
                `  ${STATE_MARKS[state]} ${String(counts[state]).padStart(3)}  ${STATE_NAMES[state]()}`,
        ),
        ...purposes.flatMap((purpose) => [
            '',
            PURPOSE_NAMES[purpose](),
            ...items.filter((item) => item.purpose === purpose).map(portItemLine),
        ]),
        ...failures(
            _('Devices whose driver waits for another one'),
            deferred?.map(({ device, reason }) => `${device}: ${reason}`),
        ),
        ...failures(
            _('Firmware that did not load at the first try'),
            firmware?.map(({ file, error }) => `${file}: ${error}`),
        ),
        ...(record.log_is_cut ? [`  ? ${_("the kernel's log begins too late; there may be more")}`] : []),
        ...failures(
            _('Remote processors that do not run'),
            stopped?.map(({ name, state, firmware: file }) =>
                [`${name}: ${state}`, file].filter(Boolean).join('  '),
            ),
        ),
        '',
        _(
            'A driver that took a chip does not mean that it works: nobody tried it here. The parts inside the processor are not compared.',
        ),
    ].join('\n');
}

const RESULTS: Readonly<Record<TryRecord['result'], () => string>> = {
    refused: () => _('refused'),
    runs: () => _('runs'),
    'came back': () => _('came back'),
    silent: () => _('silent'),
};

export const tryLogText = ({ logs, notes }: TryLogRecord): string =>
    [...logs.map((path) => fmt(_('Kept log: {path}'), { path })), ...notes].join('\n');

export function tryText(record: TryRecord): string {
    const { result, said, usb, seconds, path } = record;
    return [
        fmt(_('Result: {result}'), { result: RESULTS[result]() }),
        ...(said === undefined ? [] : [said]),
        ...(usb.length > 0
            ? usb.map(usbEventText)
            : result === 'refused' && said !== undefined
              ? []
              : [fmt(_('Nothing changed on the USB port in {seconds} s.'), { seconds })]),
        tryLogText(record),
        fmt(_('Folder: {path}'), { path: path ?? '-' }),
    ].join('\n');
}

export const zipText = ({ file, lines, notes }: ZipRecord): string =>
    [...lines.map((line) => `  ${line}`), fmt(_('{file} is installed.'), { file }), ...notes].join('\n');

export const updateAndroidText = ({ lines, file, saved_boot, notes }: UpdateAndroidRecord): string =>
    [
        ...lines.map((line) => `  ${line}`),
        fmt(_('{file} is installed.'), { file }),
        fmt(_('The start image of the Linux is saved: {path}'), { path: saved_boot }),
        ...notes,
    ].join('\n');

const ANDROID_SIDE: Record<SharedFoldersRecord['android'], () => string> = {
    current: () => _('Android has the files of the bench for this.'),
    other: () => _('Android has other files for this than this bench brings: --rom renews them.'),
    none: () => _('Android does not have the files of the bench for this: --rom installs them.'),
    unknown: () => '',
};

export const sharedFoldersText = ({
    partition,
    folders,
    android,
    problems,
    notes,
}: SharedFoldersRecord): string =>
    [
        ...(partition
            ? [
                  folders.length === 0
                      ? _('The two systems share no folders.')
                      : fmt(_('The two systems share: {names}'), { names: folderNames(folders) }),
                  ANDROID_SIDE[android](),
              ]
            : []),
        ...problems,
        ...notes,
    ]
        .filter((line) => line !== '')
        .join('\n');

const partitionRow = ({ number, name, bytes }: SharedPartitionRecord['partitions'][number]): string =>
    `${String(number).padStart(3)}  ${name.padEnd(20)} ${partitionSizeText(bytes).padStart(10)}`;

export const partitionText = ({ change, partitions, saved_table, notes }: PartitionRecord): string =>
    [
        change === 'make'
            ? _('The phone has the partition for the shared folders.')
            : _('The partition for the shared folders is gone, and Linux has its room.'),
        ...partitions.map(partitionRow),
        ...(saved_table === undefined
            ? []
            : [fmt(_('The old and the new partition table are saved in {path}'), { path: saved_table })]),
        ...notes,
    ].join('\n');

export const wayBackText = ({ linux, consequences, notes }: PartitionWayBackRecord): string =>
    [_('The plan:'), partitionRow(linux), '', ...consequences, ...notes].join('\n');

export function sharedPartitionText({
    partitions,
    room,
    plan,
    problems,
    notes,
}: SharedPartitionRecord): string {
    return [
        ...partitions.map(partitionRow),
        '',
        ...(room === undefined
            ? []
            : [
                  fmt(_('Linux has {bytes} and uses {used} of it.'), {
                      bytes: partitionSizeText(room.bytes),
                      used: partitionSizeText(room.used),
                  }),
                  ...(room.largestShared === undefined
                      ? []
                      : [
                            room.largestShared === 0
                                ? _(
                                      'Linux has no room to give: it has to keep what it uses and some free space.',
                                  )
                                : fmt(
                                      _(
                                          'The shared folders can get up to {largest}: --size 20G makes room for them, with --dry-run it only shows the plan.',
                                      ),
                                      {
                                          largest: partitionSizeText(room.largestShared),
                                      },
                                  ),
                        ]),
              ]),
        ...(plan === undefined
            ? []
            : ['', _('The plan:'), partitionRow(plan.linux), partitionRow(plan.shared), '']),
        ...problems,
        ...notes,
    ].join('\n');
}

const evidenceText = ({ name, hint }: EvidenceRecord): string => `${name}. ${hint}`;

function lockText(unlocked: boolean | undefined): string {
    if (unlocked === undefined) return _('the lock state is unknown');
    return unlocked ? _('the bootloader is unlocked') : _('the bootloader is locked');
}

export function phonesText({
    phones,
    hint,
}: {
    readonly phones: readonly PhoneRecord[];
    readonly hint?: string;
}): string {
    const last = hint === undefined ? [] : [hint];
    if (phones.length === 0) return [_('There is no phone on the cable.'), ...last].join('\n');
    return phones
        .flatMap((phone) => [
            `${phone.port}  ${phone.phone}${phone.codename === undefined ? '' : ` (${phone.codename})`}`,
            `    ${phone.link}, ${lockText(phone.unlocked)}`,
            ...(phone.codename === undefined && phone.names.length > 0
                ? [`    ${fmt(_('it calls itself {names}'), { names: phone.names.join(', ') })}`]
                : []),
            ...(phone.battery_ok === false ? [`    ${_('the battery is too low for an install')}`] : []),
            ...(phone.problem === undefined ? [] : [`    ${phone.problem}`]),
        ])
        .concat(last)
        .join('\n');
}

export function captureText(record: PhoneCaptureRecord): string {
    const { codename, path, hardware, system, images, files, facts, missing, notes } = record;
    const size = (bytes: number): string => GLib.format_size(bytes);
    return [
        fmt(_('The drivers and hardware facts of {codename} are saved:'), { codename }),
        ...images.map(({ partition, bytes }) => `  - ${partition}  ${size(bytes)}`),
        ...(files === undefined ? [] : [`  - ${files.name}  ${size(files.bytes)}`]),
        ...(facts.length === 0 ? [] : [`  - ${facts.join(', ')}`]),
        ...missing.map(({ name, error }) => `  ! ${name}: ${error}`),
        fmt(_('System: {system}'), { system: system || '-' }),
        fmt(_('Folder: {path}'), { path }),
        ...(hardware === undefined ? [] : [fmt(_('The hardware on one page: {path}'), { path: hardware })]),
        ...notes,
    ].join('\n');
}

export function backupText({ codename, path, saved, empty, failed, notes }: BackupRecord): string {
    return [
        fmt(_('The data that exists only in this phone ({codename}) is saved:'), { codename }),
        ...saved.map(({ partition, bytes }) => `  - ${partition}  ${GLib.format_size(bytes)}`),
        ...(empty.length === 0
            ? []
            : [fmt(_('Empty on this phone: {partitions}'), { partitions: empty.join(', ') })]),
        ...failed.map(({ partition, error }) =>
            fmt(_('Not saved: {partition}, {error}'), { partition, error }),
        ),
        fmt(_('The files are in {path}'), { path }),
        ...notes,
    ].join('\n');
}

export function offersText({ phone, codename, offers, problems }: OffersRecord): string {
    const systems = offers.flatMap((offer) => [
        '',
        `${offer.name} (${offer.system})`,
        `  ${offer.summary}`,
        `  ${evidenceText(offer.evidence)}`,
        ...offer.notes.map((note) => `  ${note}`),
        ...offer.releases.map(
            ({ version, channel, variant, date }) =>
                `  - ${[version, channel, variant, date].filter(Boolean).join('  ')}`,
        ),
        offer.support === 'automatic'
            ? `  ${fmt(_('The bench can install it: phone-bench system-plan {system}'), { system: offer.system })}`
            : `  ${fmt(_('Install it the way of the project: {url}'), { url: offer.installer?.url ?? offer.url })}`,
    ]);
    return [
        `${phone} (${codename})`,
        ...(offers.length === 0 ? [_('No system the bench knows is offered for this phone.')] : systems),
        ...problems.map(
            ({ system, error }) => `\n${fmt(_('{system} could not be asked: {error}'), { system, error })}`,
        ),
    ].join('\n');
}

export function planText(plan: PlanRecord): string {
    const list = (rows: readonly string[]): string[] => rows.map((row) => `  - ${row}`);
    return [
        fmt(_('{system} {version} on the {phone} at port {port}'), {
            system: plan.system,
            version: [plan.version, plan.channel, plan.variant].filter(Boolean).join(' '),
            phone: `${plan.phone} (${plan.codename})`,
            port: plan.port,
        }),
        ...(plan.blocked === undefined
            ? []
            : [fmt(_('This cannot start now: {reason}'), { reason: plan.blocked })]),
        evidenceText(plan.evidence),
        ...(plan.download_bytes === undefined
            ? []
            : [fmt(_('Download: {size}'), { size: GLib.format_size(plan.download_bytes) })]),
        _('Steps:'),
        ...plan.steps.map((step, index) => `  ${index + 1}. ${step}`),
        _('This is gone afterwards:'),
        ...list(plan.erases),
        _('Warnings:'),
        ...list(plan.warnings),
        fmt(_('Confirmation: {confirm}'), { confirm: plan.confirm }),
    ].join('\n');
}

export function runText(record: RunRecord): string {
    const steps = record.steps.map(
        ({ text, result, seconds }, index) => `  ${index + 1}. ${text}: ${result} (${Math.round(seconds)} s)`,
    );
    return [
        ...steps,
        ...(record.error === undefined ? [] : [record.error]),
        ...record.notes,
        record.next,
        fmt(_('Record: {id}'), { id: record.record_id }),
    ].join('\n');
}

export const reportRecordText = ({ text, url }: ReportRecord): string =>
    [text, '', _('Nothing was sent. Read the text above, then open this address to send it:'), url].join(
        '\n',
    );

/** `--confirm`, else the yes of a person who has read the plan. */
function confirmation(chosen: ChosenPlan, given: string | undefined): string {
    if (given !== undefined) return given;
    if (!isInteractive()) {
        throw new UsageError(
            _(
                'an install must be confirmed: pass --confirm with the text its --dry-run prints, or run it at a terminal',
            ),
        );
    }
    const { steps } = planRecord(chosen);
    console.error([_('Steps:'), ...steps.map((step, index) => `  ${index + 1}. ${step}`), ''].join('\n'));
    if (chosen.blocked !== undefined) throw new InstallError(chosen.blocked);
    requireYes(installQuestion(chosen.plan, chosen.port));
    return installConfirmation(chosen.plan, chosen.port);
}

/** Ctrl+C, a closed terminal and a shutdown only ask to stop: a run that writes goes on to its end. */
const STOP_SIGNALS = ['SIGINT', 'SIGHUP', 'SIGTERM'] as const;

/** Runs `work`; the signals only set the answer of `cancelled`. */
async function withInterrupt<T>(work: (cancelled: () => boolean) => Promise<T>): Promise<T> {
    let asked = false;
    const handler = (): void => {
        asked = true;
        try {
            console.error(
                _(
                    'Stopping, unless the bench writes to the phone already: then it goes on. Do not unplug it.',
                ),
            );
        } catch {
            // The terminal is gone.
        }
    };
    for (const signal of STOP_SIGNALS) process.on(signal, handler);
    try {
        return await work(() => asked);
    } finally {
        for (const signal of STOP_SIGNALS) process.off(signal, handler);
    }
}

async function install(chosen: ChosenPlan, confirm: string | undefined, json: boolean): Promise<number> {
    const given = confirmation(chosen, confirm);
    const record = await withInterrupt((cancelled) =>
        runPlan(realSystems(), chosen, {
            confirm: given,
            cancelled,
            // The progress goes to stderr: stdout is the record.
            onEvent: eventLines(chosen.plan.steps.length, (line) => console.error(line)),
            ...(isInteractive() && {
                personDone: async () => {
                    const answer = readAnswer(
                        _('Press Enter when it is done, or type "stop" to end the install here: '),
                    );
                    if (answer === undefined || answer.trim().toLowerCase() === 'stop') {
                        throw new InstallError(_('the person at the phone ended the install here'));
                    }
                },
            }),
        }),
    );
    emit(record, json, runText);
    return record.result === 'done' ? EXIT.ok : EXIT.readOnly;
}

const port = {
    type: 'string',
    describe: _('USB port of the phone from system-phones, when several are attached'),
} as const;
const system = {
    system: {
        type: 'string',
        demandOption: true,
        describe: _('the system from system-offers, for example lineageos'),
    },
} as const;
const releaseOptions = {
    json: jsonOption(),
    port,
    'release-version': { type: 'string', describe: _('the version (default: the first one offered)') },
    channel: { type: 'string', describe: _('the channel, for example stable') },
    variant: { type: 'string', describe: _('the variant, for example phosh') },
} as const;
const planRequest = (args: {
    system: string;
    port?: string;
    releaseVersion?: string;
    channel?: string;
    variant?: string;
}) => ({
    system: args.system,
    port: args.port,
    version: args.releaseVersion,
    channel: args.channel,
    variant: args.variant,
});
const names = (list: string | undefined): string[] =>
    (list ?? '')
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean);

export const systemCommands: readonly CommandModule[] = [
    command({
        name: 'system-phones',
        describe: _('list the phones on the cable, their model and lock state; only reads'),
        options: { json: jsonOption() },
        run: async ({ json }) => emit(await systemPhones(realSystems()), json, phonesText),
    }),
    command({
        name: 'system-backup',
        describe: _('save what exists only in this phone (IMEI, calibration); reads the phone as root'),
        options: { json: jsonOption(), port },
        run: async ({ json, port: at }) =>
            emit(
                await systemBackup(realSystems(), { port: at }, (line) => console.error(line)),
                json,
                backupText,
            ),
    }),
    command({
        name: 'system-capture',
        describe: _(
            'save the drivers, firmware and hardware facts of this phone, for bringing another system to it; only reads',
        ),
        options: {
            json: jsonOption(),
            port,
            from: {
                type: 'string',
                describe: _('take the drivers out of the download of this system instead, for example miui'),
            },
            phone: {
                type: 'string',
                describe: _('with --from: the codename, when no phone is on the cable'),
            },
            release: { type: 'string', describe: _('with --from: the version; default the first one') },
            ssh: {
                type: 'string',
                describe: _('capture a phone that runs Linux: what ssh takes, an alias or user@host'),
            },
            codename: {
                type: 'string',
                describe: _('with --ssh: the codename, when its device tree does not tell'),
            },
            'accept-new-host-key': {
                type: 'boolean',
                default: false,
                describe: _('with --ssh: trust the host key the phone shows now, after a reinstall'),
            },
        },
        run: async ({ json, port: at, from, phone, release, ssh, codename, acceptNewHostKey }) => {
            const say = (line: string): void => console.error(line);
            if (ssh !== undefined) {
                if (at !== undefined || from !== undefined) {
                    throw new UsageError(_('--ssh does not go together with --port or --from'));
                }
                const request = { host: ssh, codename, acceptNewHostKey };
                emit(await systemCaptureLinux(realSystems(), request, say), json, captureText);
                return;
            }
            if (codename !== undefined || acceptNewHostKey) {
                throw new UsageError(_('--codename and --accept-new-host-key need --ssh'));
            }
            const record =
                from === undefined
                    ? await systemCapture(realSystems(), { port: at }, say)
                    : await systemCaptureRelease(
                          realSystems(),
                          PHONE_MODELS,
                          { system: from, port: at, codename: phone, version: release },
                          say,
                      );
            emit(record, json, captureText);
        },
    }),
    command({
        name: 'system-hardware [capture]',
        describe: _('show the hardware of a captured phone, and which chips the mainline Linux kernel knows'),
        positionals: { capture: { type: 'string', describe: _('its id; default the newest one') } },
        options: { json: jsonOption() },
        run: ({ json, capture }) =>
            emit(systemHardware(realSystems(), { capture }), json, ({ text }) => text.trimEnd()),
    }),
    command({
        name: 'system-port-state [linux] [android]',
        describe: _(
            'say how far Linux is on a phone: what it does with every chip Android uses, and what failed',
        ),
        positionals: {
            linux: {
                type: 'string',
                describe: _('the id of a capture made with --ssh; default the newest one'),
            },
            android: {
                type: 'string',
                describe: _('the id of a capture of its Android; default the newest one of the same phone'),
            },
        },
        options: { json: jsonOption() },
        run: ({ json, linux, android }) =>
            emit(systemPortState(realSystems(), { linux, android }), json, portStateText),
    }),
    command({
        name: 'system-compare [first] [second]',
        describe: _(
            'show which drivers differ between two captures, for example of the maker and of LineageOS',
        ),
        positionals: {
            first: { type: 'string', describe: _('its id; default the two newest of one phone') },
            second: { type: 'string', describe: _('the id of the other one') },
        },
        options: {
            area: { type: 'string', choices: DRIVER_AREAS, describe: _('name the files for this purpose') },
            path: { type: 'string', describe: _('name the files with this in their path') },
            list: { type: 'boolean', describe: _('name every file that differs') },
            json: jsonOption(),
        },
        run: async ({ json, ...request }) =>
            emit(await systemCompare(realSystems(), request), json, comparisonLines),
    }),
    command({
        name: 'system-files [capture]',
        describe: _(
            'list the files in the drivers and the firmware of a captured phone, and copy them out with --to',
        ),
        positionals: { capture: { type: 'string', describe: _('its id; default the newest one') } },
        options: {
            partition: { type: 'string', describe: _('only this one, for example vendor or modem') },
            path: { type: 'string', describe: _('name the files with this in their path') },
            area: { type: 'string', choices: DRIVER_AREAS, describe: _('name the files for this purpose') },
            to: { type: 'string', describe: _('copy them into this new or empty directory') },
            json: jsonOption(),
        },
        run: ({ json, ...request }) => emit(systemFiles(realSystems(), request), json, filesText),
    }),
    command({
        name: 'system-boot-check <image>',
        describe: _(
            'check a boot image you built: would this phone start it? Compares it with a capture, needs no phone',
        ),
        positionals: { image: { type: 'string', demandOption: true, describe: _('the file') } },
        options: {
            partition: {
                type: 'string',
                choices: IMAGE_TARGETS,
                default: 'boot',
                describe: _('the partition the image is meant for'),
            },
            capture: { type: 'string', describe: _('its id; default the newest one') },
            json: jsonOption(),
        },
        run: ({ json, ...request }) => {
            const record = systemBootCheck(realSystems(), request);
            emit(record, json, bootCheckText);
            if (!record.may_start) process.exitCode = EXIT.refused;
        },
    }),
    command({
        name: 'system-boot-for-recovery <boot>',
        describe: _(
            'make an image for the recovery partition out of the boot image of a system, for a second system on the phone; only writes a file',
        ),
        positionals: { boot: { type: 'string', demandOption: true, describe: _('the boot image') } },
        options: {
            dtbo: {
                type: 'string',
                demandOption: true,
                describe: _('the dtbo image of the same version of that system'),
            },
            to: { type: 'string', demandOption: true, describe: _('the new file') },
            capture: {
                type: 'string',
                describe: _(
                    'the capture that knows the size of the recovery partition; default the newest one',
                ),
            },
            size: {
                type: 'number',
                describe: _('the size of the recovery partition in bytes, instead of a capture'),
            },
            json: jsonOption(),
        },
        run: async ({ json, boot, dtbo, to, capture, size }) =>
            emit(
                await systemBootForRecovery(realSystems(), { boot, dtbo, to, capture, bytes: size }),
                json,
                bootForRecoveryText,
            ),
    }),
    command({
        name: 'system-try [image]',
        describe: _(
            'start a boot image you built once from memory and say what happened; asks first, needs a capture of the phone',
        ),
        positionals: { image: { type: 'string', describe: _('the file') } },
        options: {
            port,
            seconds: {
                type: 'number',
                default: TRY_SECONDS,
                describe: _('how long to watch the USB port after the start'),
            },
            log: {
                type: 'boolean',
                default: false,
                describe: _(
                    'start nothing; only fetch the logs the last kernel and the bootloader kept, from a phone that runs Android now',
                ),
            },
            json: jsonOption(),
        },
        run: async ({ json, image, port: at, seconds, log }) => {
            if (log === (image !== undefined)) throw new UsageError(_('give either an image or --log'));
            const backend = realSystems();
            if (image === undefined) {
                emit(await systemTryLog(backend, { port: at }), json, tryLogText);
                return EXIT.ok;
            }
            const plan = await systemTryPlan(backend, { image, port: at, seconds });
            requireYes(tryQuestion(plan));
            const record = await systemTry(
                backend,
                plan,
                { confirm: tryConfirmation(plan), seconds },
                (line) => console.error(line),
            );
            emit(record, json, tryText);
            return record.result === 'refused' ? EXIT.refused : EXIT.ok;
        },
    }),
    command({
        name: 'system-zip <file>',
        describe: _(
            'install a zip for the recovery with nobody at the phone: starts its recovery from memory, open for this computer only; asks first',
        ),
        positionals: { file: { type: 'string', demandOption: true, describe: _('the file') } },
        options: {
            port,
            sha256: {
                type: 'string',
                describe: _('the SHA-256 its project names; without it nothing vouches for the file'),
            },
            recovery: {
                type: 'string',
                describe: _(
                    'the recovery image of the installed system; default the one in the newest capture of the phone',
                ),
            },
            stay: {
                type: 'boolean',
                default: false,
                describe: _('leave the phone in its recovery afterwards, for another file'),
            },
            json: jsonOption(),
        },
        run: async ({ json, port: at, file, sha256, recovery, stay }) => {
            const backend = realSystems();
            const plan = await systemZipPlan(backend, { port: at, file, sha256, recovery, stay });
            requireYes(packageQuestion(plan));
            const record = await withInterrupt((cancelled) =>
                systemZip(backend, plan, { confirm: packageConfirmation(plan), cancelled }, (line) =>
                    console.error(line),
                ),
            );
            emit(record, json, zipText);
        },
    }),
    command({
        name: 'system-shared-folders',
        describe: _(
            'show or choose the folders that the two systems of a phone share, for example Linux and Android; a change asks first',
        ),
        options: {
            port,
            folders: {
                type: 'string',
                describe: fmt(
                    _(
                        'the new choice, with commas between them: {names}; or none. Without it nothing changes',
                    ),
                    { names: SHARED_FOLDERS.join(',') },
                ),
            },
            rom: {
                type: 'string',
                describe: _(
                    'the zip of the installed Android: also installs or renews what Android needs to share the folders',
                ),
            },
            sha256: {
                type: 'string',
                describe: _('the SHA-256 its project names; without it nothing vouches for the file'),
            },
            recovery: {
                type: 'string',
                describe: _(
                    'the recovery image of that Android; default the one in its zip, then the one in the newest capture of the phone',
                ),
            },
            json: jsonOption(),
        },
        run: async ({ json, port: at, folders, rom, sha256, recovery }) => {
            const backend = realSystems();
            if (folders === undefined) {
                if ((rom ?? sha256 ?? recovery) !== undefined) {
                    throw new UsageError(_('name the folders with --folders too'));
                }
                emit(await systemSharedFolders(backend, { port: at }), json, sharedFoldersText);
                return;
            }
            const plan = await systemSharedFoldersPlan(backend, {
                port: at,
                folders: chosenFolders(folders),
                rom,
                sha256,
                recovery,
            });
            requireYes(sharedFoldersQuestion(plan));
            const record = await withInterrupt((cancelled) =>
                systemShareFolders(
                    backend,
                    plan,
                    { confirm: sharedFoldersConfirmation(plan), cancelled },
                    (line) => console.error(line),
                ),
            );
            emit(record, json, sharedFoldersText);
        },
    }),
    command({
        name: 'system-shared-partition',
        describe: _(
            'show whether a phone with Linux and Android has room for the partition of the shared folders; with --size make it, with --undo take it away; both ask first',
        ),
        options: {
            port,
            size: { type: 'string', describe: _('make it this large, for example 20G; Linux gets smaller') },
            undo: {
                type: 'boolean',
                default: false,
                describe: _('take it away with all its files and give the room back to Linux'),
            },
            'dry-run': {
                type: 'boolean',
                default: false,
                describe: _('only show the plan for --size or --undo; needs no --recovery'),
            },
            recovery: {
                type: 'string',
                describe: _(
                    'the recovery image of the installed system; default the one in the newest capture of the phone',
                ),
            },
            json: jsonOption(),
        },
        run: async ({ json, port: at, size, undo, dryRun, recovery }) => {
            const backend = realSystems();
            const bytes = size === undefined ? undefined : partitionSize(size);
            if (undo && bytes !== undefined) throw new UsageError(_('--undo goes without --size'));
            const shows = dryRun || (!undo && bytes === undefined);
            if (shows && recovery !== undefined) {
                throw new UsageError(
                    _('--recovery is only for a change: --size or --undo without --dry-run'),
                );
            }
            if (undo && dryRun) {
                emit(await systemPartitionWayBack(backend, { port: at }), json, wayBackText);
                return;
            }
            if (shows) {
                emit(await systemSharedPartition(backend, { port: at, bytes }), json, sharedPartitionText);
                return;
            }
            const plan = await systemPartitionPlan(backend, { port: at, bytes, recovery });
            requireYes(partitionQuestion(plan));
            const record = await withInterrupt((cancelled) =>
                systemChangePartition(
                    backend,
                    plan,
                    { confirm: partitionConfirmation(plan), cancelled },
                    (line) => console.error(line),
                ),
            );
            emit(record, json, partitionText);
        },
    }),
    command({
        name: 'system-update-android <file>',
        describe: _(
            'update the Android of a phone with a Linux in boot and Android in recovery, and put the Linux back afterwards; asks first',
        ),
        positionals: {
            file: { type: 'string', demandOption: true, describe: _('the zip of the new Android') },
        },
        options: {
            port,
            sha256: {
                type: 'string',
                describe: _('the SHA-256 its project names; without it nothing vouches for the file'),
            },
            recovery: {
                type: 'string',
                describe: _(
                    'the recovery image of that Android; default the one in its zip, then the one in the newest capture of the phone',
                ),
            },
            boot: {
                type: 'string',
                describe: _('the saved boot image of the Linux, only after an update that broke off'),
            },
            json: jsonOption(),
        },
        run: async ({ json, port: at, file, sha256, recovery, boot }) => {
            const backend = realSystems();
            const plan = await systemUpdateAndroidPlan(backend, { port: at, file, sha256, recovery, boot });
            requireYes(androidUpdateQuestion(plan));
            const record = await withInterrupt((cancelled) =>
                systemUpdateAndroid(
                    backend,
                    plan,
                    { confirm: androidUpdateConfirmation(plan), cancelled },
                    (line) => console.error(line),
                ),
            );
            emit(record, json, updateAndroidText);
        },
    }),
    command({
        name: 'system-offers [codename]',
        describe: _('list the mobile systems for the phone on the cable, or for a codename'),
        positionals: { codename: { type: 'string', describe: _('for example fajita') } },
        options: {
            json: jsonOption(),
            port,
            refresh: {
                type: 'boolean',
                default: false,
                describe: _('fetch the lists again instead of using a copy younger than an hour'),
            },
        },
        run: async ({ json, ...request }) =>
            emit(await systemOffers(realSystems(), PHONE_MODELS, request), json, offersText),
    }),
    command({
        name: 'system-plan <system>',
        describe: _('show the steps, warnings and the confirmation of an install; only reads'),
        positionals: system,
        options: releaseOptions,
        run: async (args) =>
            emit(planRecord(await choosePlan(realSystems(), planRequest(args))), args.json, planText),
    }),
    command({
        name: 'system-install <system>',
        describe: _('ERASE the phone and install a system on it; the bootloader must be unlocked'),
        positionals: system,
        options: {
            ...releaseOptions,
            'dry-run': {
                type: 'boolean',
                default: false,
                describe: _('show the plan and the confirmation, and write nothing'),
            },
            confirm: {
                type: 'string',
                describe: _('the confirmation --dry-run prints; without it the install asks at a terminal'),
            },
        },
        run: async (args) => {
            const chosen = await choosePlan(realSystems(), planRequest(args));
            if (args.dryRun) {
                emit(planRecord(chosen), args.json, planText);
                return EXIT.ok;
            }
            return install(chosen, args.confirm, args.json);
        },
    }),
    command({
        name: 'system-report [record]',
        describe: _('print the report of an install and the address to send it from; sends nothing'),
        positionals: {
            record: { type: 'string', describe: _('the record of the install (default: the newest)') },
        },
        options: {
            json: jsonOption(),
            outcome: {
                choices: OUTCOMES,
                demandOption: true,
                describe: _('how it went, by your own look at the phone'),
            },
            comment: { type: 'string', describe: _('what others should know') },
            works: {
                type: 'string',
                describe: fmt(_('what works, with commas: {checks}'), { checks: FEEDBACK_CHECKS.join(', ') }),
            },
            broken: { type: 'string', describe: _('what does not work, from the same list') },
            open: {
                type: 'boolean',
                default: false,
                describe: _('open the address in the browser; the report is sent only from there'),
            },
        },
        run: ({ json, record, outcome, comment, works, broken, open }) => {
            const report = systemReport(realSystems(), {
                record,
                outcome,
                comment,
                works: names(works),
                broken: names(broken),
            });
            emit(report, json, reportRecordText);
            if (open && !runProgram(['xdg-open', report.url]).ok) {
                throw new BenchError(_('the browser could not be opened'));
            }
        },
    }),
];
