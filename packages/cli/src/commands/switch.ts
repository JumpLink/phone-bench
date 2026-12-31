// The Switch commands: RCM scan and payload injection, the next boot target,
// the SD card, and the root install.
//
// The names are the Python bench's: `scan`, `inject`, `sd-status`,
// `sd-partition`, `sd-format-linux`, `sd-fix-archive-bit`, `root-install`, and
// `switch-boot` after the script of that name.
// The work is in @phone-bench/core and @phone-bench/host; this module reads
// the flags, prints the record and decides the exit code.

import type { CommandModule } from 'yargs';

import {
    DEFAULT_RCM_WAIT_SECONDS,
    MAX_RCM_WAIT_SECONDS,
    RCM_USB_ID,
    USB_TIMEOUT_MS,
    _,
    UsageError,
    deviceId,
    diagnosisRecord,
    fmt,
} from '@phone-bench/core';

import {
    BOOT_TARGETS,
    copyJob,
    discoverRcmDevices,
    deviceRecord,
    dryRunRecord,
    fixCardArchiveBits,
    formatLinux,
    leaseHolder,
    installJob,
    inventoryRecord,
    listDisks,
    partition,
    runInjection,
    sleepSeconds,
    startInstall,
    switchBoot,
} from '@phone-bench/host';

import { command, emit, jsonOption } from '../command.js';
import { EXIT } from '../exit.js';
import { WORKERS } from './job.js';

// The background workers of the SD copy and the root install. The job
// command dispatches on spec.worker; the download and the write outlive it.
WORKERS['sd-copy'] = async (spec) => copyJob(spec);
WORKERS['root-install'] = async (spec) => installJob(spec);

// RCM (0955:7321), hekate's bench channel (11ec:a7e3), Sphaira's USB install and export (057e:3000),
// Apple devices in DFU mode (05ac:1227) and recovery mode (05ac:1281), where iBSS and iBoot wait,
// and openiBoot's USB console (0525:1280), which carries the OiBC protocol.
const UACCESS_DEVICES: readonly (readonly [string, string])[] = [
    ['0955', '7321'],
    ['11ec', 'a7e3'],
    ['057e', '3000'],
    ['05ac', '1227'],
    ['05ac', '1281'],
    ['0525', '1280'],
];

/** `udev-rule`: the uaccess rules for unprivileged USB access. */
export function cmdUdevRule(): number {
    for (const [vendor, product] of UACCESS_DEVICES) {
        console.log(
            `SUBSYSTEM=="usb", ATTR{idVendor}=="${vendor}", ATTR{idProduct}=="${product}", TAG+="uaccess"`,
        );
    }
    return EXIT.ok;
}

interface JsonOption {
    readonly json: boolean;
}

/** argparse's type=int: a flag given as a number must still be whole. */
function whole(value: number, name: string): number {
    if (!Number.isInteger(value)) {
        throw new UsageError(fmt(_('{name} must be a whole number'), { name }));
    }
    return value;
}

/** `scan`: the RCM consoles on USB and who leases them. */
function cmdScan({ json }: JsonOption): number {
    const records = discoverRcmDevices().map((device) => ({
        ...deviceRecord(device),
        lease: leaseHolder(deviceId(device)),
    }));
    emit({ devices: records }, json, (record) => {
        if (record.devices.length === 0) return _('No Nintendo Switch in RCM mode found.');
        const lines = [fmt(_('RCM devices ({usb}):'), { usb: RCM_USB_ID })];
        for (const device of record.devices as Record<string, unknown>[]) {
            const lease =
                device.lease !== null && device.lease !== undefined
                    ? fmt(_('leased by {holder}'), { holder: String(device.lease) })
                    : _('free');
            lines.push(
                fmt(_('{device_id}  USB {bus}/{address}  port {usb_path}  {controller}  {lease}'), {
                    device_id: String(device.device_id),
                    bus: Number(device.bus),
                    address: Number(device.address),
                    usb_path: String(device.usb_path),
                    controller: device.controller === null ? _('unknown') : String(device.controller),
                    lease,
                }),
            );
        }
        return lines.join('\n');
    });
    return EXIT.ok;
}

/** `inventory`: the registered Switch assets and whether they exist. */
function cmdInventory({ json }: JsonOption): number {
    const record = inventoryRecord();
    emit(record, json, (r) => {
        const lines = [fmt(_('Switch data: {root}'), { root: r.root })];
        for (const asset of r.assets) {
            lines.push(
                fmt(_('{id}  {kind}  {path}  {state}'), {
                    id: asset.id,
                    kind: asset.kind ?? '',
                    path: asset.path,
                    state: asset.exists ? _('present') : _('missing'),
                }),
            );
        }
        return lines.join('\n');
    });
    return EXIT.ok;
}

/** `diagnose`: what a known Switch error code means and the verified workaround. */
function cmdDiagnose({ code, json }: JsonOption & { readonly code: string }): number {
    const record = diagnosisRecord(code);
    emit(record, json, (r) =>
        [
            fmt(_('Error code: {code} ({result_hex})'), {
                code: r.code,
                result_hex: r.result_hex,
            }),
            fmt(_('Name: {name}'), { name: r.name }),
            fmt(_('Meaning: {meaning}'), { meaning: r.meaning }),
            _('Verified workaround:'),
            fmt(_('Hekate PKG3: {hekate_pkg3}'), {
                hekate_pkg3: r.safe_workaround.hekate_pkg3,
            }),
            fmt(_('Atmosphere fusee-secondary: {atmosphere_fusee_secondary}'), {
                atmosphere_fusee_secondary: r.safe_workaround.atmosphere_fusee_secondary,
            }),
            fmt(_('Effect: {effect}'), { effect: r.safe_workaround.effect }),
            _('Warnings:'),
            ...r.warnings.map((warning) => `- ${warning}`),
        ].join('\n'),
    );
    return EXIT.ok;
}

interface InjectOptions extends JsonOption {
    readonly payload: string;
    readonly device?: string;
    readonly port?: string;
    readonly purpose: string;
    readonly timeout: number;
    readonly wait: boolean;
    readonly waitTimeout?: number;
    readonly expectSha256?: string;
    readonly hekateId?: string;
    readonly hekateUms?: string;
    readonly dryRun: boolean;
}

/** `inject`: upload and trigger an RCM payload. `inject` is the seam of the tests. */
export async function cmdInject(
    options: InjectOptions,
    inject: typeof runInjection = runInjection,
): Promise<number> {
    if (options.waitTimeout !== undefined && !options.wait) {
        throw new UsageError(_('--wait-timeout requires --wait'));
    }
    if (options.wait && options.expectSha256 === undefined) {
        throw new UsageError(_('--wait requires --expect-sha256'));
    }
    whole(options.timeout, '--timeout');
    let waitTimeout: number | undefined;
    if (options.wait) {
        waitTimeout =
            options.waitTimeout === undefined
                ? DEFAULT_RCM_WAIT_SECONDS
                : whole(options.waitTimeout, '--wait-timeout');
        if (!(waitTimeout >= 1 && waitTimeout <= MAX_RCM_WAIT_SECONDS)) {
            throw new UsageError(
                fmt(_('RCM wait timeout must be between 1 and {limit} seconds'), {
                    limit: MAX_RCM_WAIT_SECONDS,
                }),
            );
        }
    }
    if (
        (options.hekateId !== undefined || options.hekateUms !== undefined) &&
        options.expectSha256 === undefined
    ) {
        throw new UsageError(_('--hekate-id and --hekate-ums require --expect-sha256'));
    }

    if (options.dryRun) {
        const record = dryRunRecord(
            options.payload,
            options.expectSha256,
            options.hekateId,
            options.hekateUms,
        );
        emit(record, options.json, (r) =>
            [
                _('Dry run; no USB device was opened.'),
                fmt(_('Payload: {bytes} bytes, SHA-256 {sha}'), {
                    bytes: Number(r.payload_bytes),
                    sha: String(r.payload_sha256),
                }),
                fmt(_('RCM envelope: {bytes} bytes in {chunks} USB chunks'), {
                    bytes: Number(r.envelope_bytes),
                    chunks: Number(r.usb_chunks),
                }),
                fmt(_('Maximum payload: {max} bytes with a {envelope}-byte envelope limit'), {
                    max: Number(r.max_payload_bytes),
                    envelope: Number(r.max_envelope_bytes),
                }),
            ].join('\n'),
        );
        return EXIT.ok;
    }

    const result = await inject(options.payload, {
        deviceId: options.device,
        port: options.port,
        purpose: options.purpose,
        timeoutMs: options.timeout,
        waitTimeout,
        expectedSha256: options.expectSha256,
        hekateEntryId: options.hekateId,
        hekateUms: options.hekateUms,
        sleep: sleepSeconds,
    });
    emit(result, options.json, (r) => {
        const target = r.target as Record<string, unknown>;
        const lines = [
            fmt(_('Target: {device_id} ({usb_path})'), {
                device_id: String(target.device_id),
                usb_path: String(target.usb_path),
            }),
            fmt(_('Payload: {bytes} bytes, SHA-256 {sha}'), {
                bytes: Number(r.payload_bytes),
                sha: String(r.payload_sha256),
            }),
        ];
        const wait = r.wait as Record<string, unknown> | undefined;
        if (wait !== undefined) {
            lines.push(
                fmt(_('RCM appeared after {seconds} seconds and {attempts} checks'), {
                    seconds: Number(wait.elapsed_seconds),
                    attempts: Number(wait.attempts),
                }),
            );
        }
        const boot = r.hekate_boot as Record<string, unknown> | undefined;
        if (boot !== undefined && 'entry_id' in boot) {
            lines.push(fmt(_('hekate boots the entry with id={entry}'), { entry: String(boot.entry_id) }));
        } else if (boot !== undefined) {
            lines.push(fmt(_('hekate opens USB mass storage for: {ums}'), { ums: String(boot.ums) }));
        }
        lines.push(_('RCM trigger submitted; the Switch may now disconnect from USB.'));
        lines.push(fmt(_('Trigger URB status: {status}'), { status: Number(r.urb_status) }));
        return lines.join('\n');
    });
    return EXIT.ok;
}

/** `switch-boot`: the next boot target, by warm reboot or through the queue. */
async function cmdSwitchBoot({
    target,
    id,
    queue,
    json,
}: JsonOption & {
    readonly target: string;
    readonly id?: string;
    readonly queue: boolean;
}): Promise<number> {
    const record = await switchBoot(target, id, { queueOnly: queue });
    emit(record, json, (r) =>
        r.action === 'rebooted'
            ? fmt(_('Warm reboot sent: {choice}'), { choice: r.line })
            : fmt(_('Queued for the next RCM visit: {choice}'), { choice: r.line }),
    );
    return EXIT.ok;
}

/** `sd-status`: the removable disks and whether they carry hekate's layout. */
function cmdSdStatus({ json }: JsonOption): number {
    const disks = listDisks();
    emit({ disks }, json, (record) => {
        if (record.disks.length === 0) return _('No removable disk found.');
        const lines: string[] = [];
        for (const disk of record.disks) {
            const state = disk.layout.hekate
                ? fmt(_('hekate layout, Linux {mib} MiB'), { mib: Number(disk.layout.linux_mib ?? 0) })
                : _("not hekate's layout");
            lines.push(
                fmt(_('{path}  {bytes}  {state}'), {
                    path: disk.path,
                    bytes: disk.bytes,
                    state,
                }),
            );
            for (const part of disk.partitions) {
                lines.push(
                    fmt(_('  {path}  start {start}  sectors {sectors}  {type}  {fstype}  {label}'), {
                        path: part.path,
                        start: part.start,
                        sectors: part.sectors,
                        type: part.type ?? '-',
                        fstype: part.fstype ?? '-',
                        label: part.label ?? '-',
                    }),
                );
            }
        }
        return lines.join('\n');
    });
    return EXIT.ok;
}

/** `sd-partition`: wipe and lay the card out as hekate does. */
function cmdSdPartition(
    options: JsonOption & {
        readonly device: string;
        readonly linuxGib: number;
        readonly confirmBytes: number;
        readonly dryRun: boolean;
    },
): number {
    const record = partition(
        options.device,
        whole(options.linuxGib, '--linux-gib') * 1024,
        whole(options.confirmBytes, '--confirm-bytes'),
        {
            dryRun: options.dryRun,
        },
    );
    emit(record, options.json, (r) => {
        const lines = [...(r.steps as string[])];
        lines.push(options.dryRun ? _('Plan only, nothing written.') : _('Partitioned.'));
        return lines.join('\n');
    });
    return EXIT.ok;
}

/** `sd-format-linux`: ext4 on the card's Linux partition. */
function cmdSdFormatLinux(
    options: JsonOption & {
        readonly device: string;
        readonly label: string;
        readonly dryRun: boolean;
    },
): number {
    const record = formatLinux(options.device, { label: options.label, dryRun: options.dryRun });
    emit(record, options.json, (r) =>
        options.dryRun
            ? fmt(_("Would format {partition} as ext4 '{label}'."), {
                  partition: String(r.partition),
                  label: String(r.label),
              })
            : fmt(_("Formatted {partition} as ext4 '{label}'."), {
                  partition: String(r.partition),
                  label: String(r.label),
              }),
    );
    return EXIT.ok;
}

/** `sd-fix-archive-bit`: hekate's Fix Archive Bit, from the host. */
function cmdSdFixArchiveBit(
    options: JsonOption & {
        readonly device: string;
        readonly dryRun: boolean;
    },
): number {
    const record = fixCardArchiveBits(options.device, { dryRun: options.dryRun });
    emit(record, options.json, (r) =>
        options.dryRun
            ? fmt(_('{folders} folders: would set the archive bit on {set}, clear it on {cleared}.'), {
                  folders: Number(r.folders),
                  set: Number(r.set),
                  cleared: Number(r.cleared),
              })
            : fmt(_('{folders} folders: archive bit set on {set}, cleared on {cleared}.'), {
                  folders: Number(r.folders),
                  set: Number(r.set),
                  cleared: Number(r.cleared),
              }),
    );
    return EXIT.ok;
}

/** `root-install`: write a root file system onto the console's Linux partition. */
async function cmdRootInstall(
    options: JsonOption & {
        readonly image: string;
        readonly partition: string;
        readonly payload?: string;
        readonly debs?: string;
        readonly dryRun: boolean;
    },
): Promise<number> {
    const record = await startInstall(options.image, options.partition, {
        payload: options.payload,
        debsDir: options.debs,
        dryRun: options.dryRun,
    });
    emit(record, options.json, (r) => {
        const image = r.image as Record<string, unknown>;
        return options.dryRun
            ? fmt(_('Would write {size} bytes from {image} to {partition}.'), {
                  size: Number(image.size),
                  image: String(image.path),
                  partition: String(r.dest),
              })
            : fmt(_('Started job {job}: {size} bytes to {partition}.'), {
                  job: String(r.job),
                  size: Number(image.size),
                  partition: String(r.dest),
              });
    });
    return EXIT.ok;
}

const injectOptions = {
    json: jsonOption(),
    device: { type: 'string', describe: _('exact workbench device identity'), conflicts: 'port' },
    port: { type: 'string', describe: _('USB sysfs name or device port path') },
    purpose: { type: 'string', default: 'switch-rcm-payload', describe: _('lease purpose') },
    timeout: {
        type: 'number',
        default: USB_TIMEOUT_MS,
        describe: _('USB transfer timeout in milliseconds (default: 1000)'),
    },
    wait: { type: 'boolean', default: false, describe: _('wait for one RCM device before injecting') },
    'wait-timeout': {
        type: 'number',
        describe: _('RCM wait timeout in seconds (default: 120, maximum: 3600)'),
    },
    'expect-sha256': { type: 'string', describe: _('expected payload SHA-256; required with --wait') },
    'hekate-id': {
        type: 'string',
        describe: _('let a hekate payload boot the ini entry with this id= at once'),
        conflicts: 'hekate-ums',
    },
    'hekate-ums': {
        choices: ['sd'] as const,
        describe: _('let a hekate payload open USB mass storage at once'),
    },
    'dry-run': { type: 'boolean', default: false, describe: _('validate without opening USB') },
} as const;

const subcommands = [
    command({
        name: 'udev-rule',
        describe: _('print the udev rules for unprivileged USB access'),
        run: cmdUdevRule,
    }),
    command({
        name: 'scan',
        describe: _('list Nintendo Switch devices in RCM mode'),
        options: { json: jsonOption() },
        run: cmdScan,
    }),
    command({
        name: 'inventory',
        describe: _('list the registered Switch assets and whether they exist'),
        options: { json: jsonOption() },
        run: cmdInventory,
    }),
    command({
        name: 'diagnose <code>',
        describe: _('explain a known Switch error code'),
        positionals: { code: { type: 'string', demandOption: true } },
        options: { json: jsonOption() },
        run: cmdDiagnose,
    }),
    command({
        name: 'inject <payload>',
        describe: _('upload and trigger an RCM payload'),
        positionals: { payload: { type: 'string', demandOption: true } },
        options: injectOptions,
        run: cmdInject,
    }),
    command({
        name: 'switch-boot <target> [id]',
        describe: _('boot the Switch into a hekate entry, USB mass storage or the menu'),
        positionals: {
            target: { choices: BOOT_TARGETS, demandOption: true },
            id: { type: 'string', describe: _('the ini id= of the entry, for the target id') },
        },
        options: {
            json: jsonOption(),
            queue: {
                type: 'boolean',
                default: false,
                describe: _('only queue the choice for the next RCM visit'),
            },
        },
        run: cmdSwitchBoot,
    }),
    command({
        name: 'sd-status',
        describe: _("list removable disks and whether they carry hekate's SD layout"),
        options: { json: jsonOption() },
        run: cmdSdStatus,
    }),
    command({
        name: 'sd-partition <device>',
        describe: _('wipe and repartition a Switch SD card as hekate does'),
        positionals: { device: { type: 'string', demandOption: true } },
        options: {
            json: jsonOption(),
            'linux-gib': {
                type: 'number',
                demandOption: true,
                describe: _('size of the Linux partition, 0 for none'),
            },
            'confirm-bytes': {
                type: 'number',
                demandOption: true,
                describe: _("the disk's size in bytes, as sd-status shows it"),
            },
            'dry-run': { type: 'boolean', default: false, describe: _('show the plan without writing') },
        },
        run: cmdSdPartition,
    }),
    command({
        name: 'sd-format-linux <device>',
        describe: _('format the Linux partition of a hekate SD card as ext4'),
        positionals: { device: { type: 'string', demandOption: true } },
        options: {
            json: jsonOption(),
            label: { type: 'string', default: 'vibeos', describe: _('file system label') },
            'dry-run': { type: 'boolean', default: false, describe: _('show the plan without writing') },
        },
        run: cmdSdFormatLinux,
    }),
    command({
        name: 'sd-fix-archive-bit <device>',
        describe: _('set the FAT archive bit Horizon needs on game folders, as hekate does'),
        positionals: { device: { type: 'string', demandOption: true } },
        options: {
            json: jsonOption(),
            'dry-run': { type: 'boolean', default: false, describe: _('show the plan without writing') },
        },
        run: cmdSdFixArchiveBit,
    }),
    command({
        name: 'root-install <image>',
        describe: _("write a root file system onto the console's Linux partition over SSH"),
        positionals: { image: { type: 'string', demandOption: true } },
        options: {
            json: jsonOption(),
            partition: {
                type: 'string',
                default: '/dev/mmcblk0p2',
                describe: _('partition on the console (default: /dev/mmcblk0p2)'),
            },
            payload: { type: 'string', describe: _('tar to unpack into the written root') },
            debs: { type: 'string', describe: _('directory of .deb files for the first boot') },
            'dry-run': { type: 'boolean', default: false, describe: _('show the plan without writing') },
        },
        run: cmdRootInstall,
    }),
];

export const switchCommands: CommandModule[] = subcommands;
