// The systems a phone can get. An install is a job; system_job follows it.

import {
    IMAGE_TARGETS,
    DRIVER_AREAS,
    FEEDBACK_CHECKS,
    PHONE_MODELS,
    UsageError,
    installConfirmation,
    installQuestion,
    packageConfirmation,
    packageQuestion,
    androidUpdateConfirmation,
    androidUpdateQuestion,
    SHARED_FOLDERS,
    chosenFolders,
    sharedFoldersConfirmation,
    sharedFoldersQuestion,
    partitionSize,
    partitionConfirmation,
    partitionQuestion,
    tryConfirmation,
    tryQuestion,
} from '@phone-bench/core';
import {
    OUTCOMES,
    choosePlan,
    continueSystemJob,
    jobStatus,
    planRecord,
    realSystems,
    startSystemInstall,
    sharedFoldersPlanRecord,
    startSharedFolders,
    startSystemZip,
    startUpdateAndroid,
    systemUpdateAndroidPlan,
    updateAndroidPlanRecord,
    systemSharedFolders,
    systemSharedFoldersPlan,
    systemSharedPartition,
    systemPartitionPlan,
    systemPartitionWayBack,
    partitionPlanRecord,
    startPartitionChange,
    systemBackup,
    systemBootCheck,
    systemCapture,
    systemCaptureRelease,
    systemCompare,
    systemBootForRecovery,
    systemFiles,
    systemHardware,
    systemJobsRoot,
    systemOffers,
    systemPhones,
    systemCaptureLinux,
    systemPortState,
    systemReport,
    systemTry,
    systemTryLog,
    systemTryPlan,
    systemZipPlan,
    tryPlanRecord,
    zipPlanRecord,
} from '@phone-bench/host';
import type { PlanRequest } from '@phone-bench/host';

import { consent } from '../../ask.js';
import { optionalText, schema } from '../tool.js';
import type { Tool } from '../tool.js';

const PORT = {
    type: 'string',
    description: 'USB port of the phone from system_phones; needed when several are attached',
};
const RELEASE = {
    system: { type: 'string', description: 'the system id from system_offers, e.g. lineageos' },
    port: PORT,
    version: { type: 'string', description: 'a version from system_offers; default the first release' },
    channel: { type: 'string', description: 'a channel from system_offers' },
    variant: { type: 'string', description: 'a variant from system_offers' },
};
const CHECKS = { type: 'array', items: { type: 'string', enum: FEEDBACK_CHECKS } };

const planRequest = (args: Record<string, unknown>): PlanRequest => ({
    system: String(args.system),
    port: optionalText(args.port),
    version: optionalText(args.version),
    channel: optionalText(args.channel),
    variant: optionalText(args.variant),
});
const list = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

export const systemTools: readonly Tool[] = [
    {
        name: 'system_phones',
        description:
            'List the phones on the cable with their USB port, model, mode, lock state and what stands in the way (USB debugging not allowed, no permission). hint says what this computer needs: power, or another role on its USB-C cable. Only reads. match "exact" is the only one an install accepts.',
        inputSchema: schema(),
        readOnly: true,
        handler: () => systemPhones(realSystems()),
    },
    {
        name: 'system_backup',
        description:
            'Save the partitions that exist only in this one phone (IMEI and radio data, sensor calibration, factory data) to a private directory on this computer, and compare each with the phone. Reads the phone, never writes it, but needs root: a system with rooted debugging, a recovery with adb, or su. Takes a minute or two. Run it when system_phones says backed_up false and before anything is installed; system_install tries it by itself. Never read, print or upload the files: they hold the IMEI. Tell the person the notes.',
        inputSchema: schema({ port: PORT }),
        readOnly: false,
        handler: (args) => systemBackup(realSystems(), { port: optionalText(args.port) }),
    },
    {
        name: 'system_capture',
        description:
            'Save what a developer needs to bring another Android or Linux to this phone, to a private directory on this computer: images of the kernel, the drivers (vendor, odm) and the firmware, the running device tree, the kernel config and log, the chips on I2C and SPI with their drivers, sensors, cameras, regulators, the log of a Qualcomm bootloader (notes has an extract), and hardware.md, one page about all of it. Only reads the phone. Best with root (then it also runs system_backup when there is none yet); without root it takes the driver files and facts a shell may read. Run it before another system replaces the one of the maker. Takes some minutes and up to a few GB. missing names what the phone did not give. Do not publish the images: they belong to their makers. With ssh it captures a phone that runs Linux instead: only facts, no images, for system_port_state.',
        inputSchema: schema({
            port: PORT,
            from: {
                type: 'string',
                description:
                    'a system id from system_offers, e.g. miui: take the kernel and the drivers out of its download instead, without touching a phone. Brings back the drivers of the maker after another system replaced them. Downloads a few GB when it is not here yet.',
            },
            ssh: {
                type: 'string',
                description:
                    'a phone that runs Linux: what ssh takes, an alias of ~/.ssh/config or user@host, with key login. Only reads; root sees more. Take only a host the person named. A host the bench has not met yet is refused: a person runs system-capture --ssh once at a terminal.',
            },
            codename: {
                type: 'string',
                description:
                    'with from: the phone, when none is on the cable. With ssh: only when the device tree does not tell; ask the person, do not guess',
            },
            version: { type: 'string', description: 'with from: a version from system_offers' },
        }),
        readOnly: false,
        handler: (args) => {
            const [port, system] = [optionalText(args.port), optionalText(args.from)];
            const host = optionalText(args.ssh);
            if (host !== undefined) {
                if (port !== undefined || system !== undefined) {
                    throw new UsageError('ssh does not go together with port or from');
                }
                return systemCaptureLinux(realSystems(), {
                    host,
                    codename: optionalText(args.codename),
                    // An agent never trusts a host key on first use.
                    strictHostKey: true,
                });
            }
            if (system === undefined) return systemCapture(realSystems(), { port });
            return systemCaptureRelease(realSystems(), PHONE_MODELS, {
                system,
                port,
                codename: optionalText(args.codename),
                version: optionalText(args.version),
            });
        },
    },
    {
        name: 'system_hardware',
        description:
            'The hardware of a phone from a stored system_capture, as Markdown: the processor and which mainline boards use it, the chips with their driver and address, sensors, panel, and for each chip whether the mainline Linux kernel has a driver ("similar": the same part number under another name, a hint and no promise). A good start for judging how much work a port to mainline Linux is. Only reads files of this computer; needs no phone.',
        inputSchema: schema({
            capture: { type: 'string', description: 'capture_id; default the newest one with facts' },
        }),
        readOnly: true,
        handler: async (args) => systemHardware(realSystems(), { capture: optionalText(args.capture) }),
    },
    {
        name: 'system_port_state',
        description:
            'How far a port of Linux to a phone is: for every chip a system_capture of its Android proves to be in it (a driver took it there), what Linux does with it, from a system_capture with ssh. state "driven": a driver took it, which does not say that it works; "no driver": in the device tree without one; "disabled"; "absent": not in the device tree; "unsure": why says the reason, never report it as missing. matched_by "address" is certain, "name" likely. mainline names a driver for a chip that has none. Then what failed: deferred (drivers that wait), firmware that did not load, stopped remote processors; a list that is not there could not be read. The parts inside the processor are not compared. Only reads files of this computer; needs no phone.',
        inputSchema: schema({
            linux: { type: 'string', description: 'capture_id made with ssh; default the newest one' },
            android: {
                type: 'string',
                description: 'capture_id of its Android; default the newest one of the same phone',
            },
        }),
        readOnly: true,
        handler: async (args) =>
            systemPortState(realSystems(), {
                linux: optionalText(args.linux),
                android: optionalText(args.android),
            }),
    },
    {
        name: 'system_compare',
        description:
            'What differs between the drivers of two stored captures, for example the system of the maker (system_capture with from) and LineageOS: images, and for vendor, odm and so on how many files are the same, changed, or only in one, by purpose. Give area or path to get the names of the files. Files are compared by content; "unread" means the same size and a content the bench cannot read. Only reads files of this computer; takes some seconds.',
        inputSchema: schema({
            first: { type: 'string', description: 'capture_id; default the two newest of one phone' },
            second: { type: 'string', description: 'capture_id of the other one' },
            area: { type: 'string', enum: DRIVER_AREAS },
            path: { type: 'string', description: 'a part of the path, such as firmware/ or camera' },
        }),
        readOnly: true,
        handler: async (args) =>
            systemCompare(realSystems(), {
                first: optionalText(args.first),
                second: optionalText(args.second),
                area: optionalText(args.area),
                path: optionalText(args.path),
            }),
    },
    {
        name: 'system_files',
        description:
            'List the files inside the images of a stored capture (vendor, odm, and the firmware partitions such as modem, bluetooth and dsp), and with to copy them into a directory of this computer. For the firmware a port to Linux needs, e.g. partition modem and path adsp, or partition vendor and path firmware/a650. Give partition, path or area: a phone has thousands of files. Reads ext4, EROFS, FAT and tar without a mount and without root. Touches no phone. The files belong to their makers: never publish them.',
        inputSchema: schema({
            capture: { type: 'string', description: 'capture_id; default the newest one with facts' },
            partition: { type: 'string', description: 'vendor, odm, modem, bluetooth, dsp and so on' },
            path: { type: 'string', description: 'a part of the path' },
            area: { type: 'string', enum: DRIVER_AREAS },
            to: { type: 'string', description: 'a new or empty directory for the copies' },
        }),
        readOnly: false,
        handler: async (args) => {
            const [partition, path, area] = [args.partition, args.path, args.area].map(optionalText);
            if (partition === undefined && path === undefined && area === undefined) {
                throw new UsageError('give partition, path or area');
            }
            return systemFiles(realSystems(), {
                capture: optionalText(args.capture),
                partition,
                path,
                area,
                to: optionalText(args.to),
            });
        },
    },
    {
        name: 'system_boot_check',
        description:
            'Check an Android boot image somebody built for a phone before it is started: layout against the image the phone starts today, device trees in it, and whether the bootloader can lay the dtbo overlay it uses over them (a missing label makes a phone fall back to fastboot or stay black without a word). Compares with a stored system_capture of the phone. may_start false: do not start it. true is no promise. Only reads files of this computer; needs no phone.',
        inputSchema: schema(
            {
                image: { type: 'string', description: 'path of the boot image' },
                partition: {
                    type: 'string',
                    enum: IMAGE_TARGETS,
                    description:
                        'the partition the image is meant for; default boot. With recovery it also looks for the AVB footer some bootloaders want there',
                },
                capture: { type: 'string', description: 'capture_id; default the newest one with facts' },
            },
            ['image'],
        ),
        readOnly: true,
        handler: async (args) =>
            systemBootCheck(realSystems(), {
                image: String(args.image),
                partition: IMAGE_TARGETS.find((name) => name === args.partition),
                capture: optionalText(args.capture),
            }),
    },
    {
        name: 'system_boot_for_recovery',
        description:
            'Make an image for the recovery partition out of the boot image of a system, so that a phone holds a second system there (one in boot, this one in recovery). Puts the dtbo into the image (recovery_dtbo), which the bootloader needs for recovery, and adds an unsigned AVB footer. Only for boot images of version 1 and 2, and for an unlocked phone. Take boot and dtbo from the same version of one system. Writes one new file on this computer and touches no phone. The image takes the place of the recovery when somebody flashes it: say so to the person before that. Seen to start on one phone model only, the Mi 10T Pro.',
        inputSchema: schema(
            {
                boot: { type: 'string', description: 'path of the boot image' },
                dtbo: { type: 'string', description: 'path of the dtbo image' },
                to: {
                    type: 'string',
                    description: 'path of the new file; an existing one is never replaced',
                },
                capture: {
                    type: 'string',
                    description:
                        'capture_id that knows the size of the recovery partition; default the newest one with a recovery',
                },
                size: {
                    type: 'integer',
                    description: 'the size of the recovery partition in bytes, instead of a capture',
                },
            },
            ['boot', 'dtbo', 'to'],
        ),
        readOnly: false,
        handler: (args) =>
            systemBootForRecovery(realSystems(), {
                boot: String(args.boot),
                dtbo: String(args.dtbo),
                to: String(args.to),
                capture: optionalText(args.capture),
                bytes: args.size === undefined ? undefined : Number(args.size),
            }),
    },
    {
        name: 'system_try',
        description:
            'Start a boot image somebody built once from memory (fastboot boot) on the phone on the cable, watch its USB port and say what happened. The bench writes nothing to the phone, but THE IMAGE RUNS WITH FULL RIGHTS and can change or erase anything on it, and the phone restarts. First checks the image like system_boot_check against the newest system_capture of this phone; needs one, and an unlocked bootloader. The bench asks the person itself: call it without confirm, and a yes/no question appears in front of them. When the client cannot show it, that call returns the question instead: ask the person exactly that, and after their yes call again with its confirm text. The person never has to type that text. result: "refused" (the bootloader did not start it), "runs" (something is on USB; usb has its ids), "came back" (crashed or restarted by itself), "silent" (nothing on USB: ask the person what the screen shows). When Android comes back in time and gives root, logs has the kernel log it kept in memory and, on many Qualcomm phones, the logs of the bootloader (bootloader-log-0.txt is its newest start); notes says why the bootloader refused an image. No log is normal. With log true it starts nothing and only fetches these logs, from a phone that runs Android now. Takes up to seconds plus a minute.',
        inputSchema: schema({
            image: { type: 'string', description: 'path of the boot image; leave it out with log' },
            port: PORT,
            seconds: {
                type: 'integer',
                description: 'how long to watch the USB port, 5 to 600; default 60',
            },
            log: { type: 'boolean', description: 'only fetch the kept log' },
            confirm: {
                type: 'string',
                description: 'the confirm text of the question, only after the person has said yes',
            },
        }),
        readOnly: false,
        destructive: true,
        handler: async (args, ask) => {
            const backend = realSystems();
            const [image, port] = [optionalText(args.image), optionalText(args.port)];
            if ((args.log === true) === (image !== undefined)) {
                throw new UsageError('give either image or log');
            }
            if (image === undefined) return systemTryLog(backend, { port });
            const seconds = args.seconds === undefined ? undefined : Number(args.seconds);
            const plan = await systemTryPlan(backend, { image, port, seconds });
            const confirm = await consent(ask, optionalText(args.confirm), {
                question: tryQuestion(plan),
                confirm: tryConfirmation(plan),
            });
            if (confirm === undefined) return tryPlanRecord(plan);
            return systemTry(backend, plan, { confirm, seconds });
        },
    },
    {
        name: 'system_zip',
        description:
            'Install a zip for the recovery (one with an update-binary) on the phone on the cable with nobody at the phone, as a background job (follow it with system_job). Starts the recovery of the installed system once from memory, open for the adb key of this computer only, and RUNS THE ZIP AS ROOT: it can change or erase everything on the phone. Needs an unlocked bootloader and the recovery image of the installed system: from the newest system_capture of the phone, or recovery. The recovery does not check the signature of the zip on this way, so give sha256 when the project of the file names one; take it only from there, never compute it yourself. The bench asks the person itself: call it without confirm, and a yes/no question appears in front of them. When the client cannot show it, that call returns the question instead: ask the person exactly that, with every consequence, above all what it erases and that nothing vouches for an unchecked file, and after their yes call again with its confirm text. The person never has to type that text. With stay the phone stays in its recovery for another zip, which then starts at once. Refuses zips without an installer of their own (payload.bin) and recoveries it cannot open. Tried on one phone model only.',
        inputSchema: schema(
            {
                file: { type: 'string', description: 'path of the zip' },
                port: PORT,
                sha256: { type: 'string', description: 'the SHA-256 the project of the file names' },
                recovery: {
                    type: 'string',
                    description:
                        'path of the recovery image of the installed system; default the captured one',
                },
                stay: { type: 'boolean', description: 'leave the phone in its recovery afterwards' },
                confirm: {
                    type: 'string',
                    description: 'the confirm text of the question, only after the person has said yes',
                },
            },
            ['file'],
        ),
        readOnly: false,
        destructive: true,
        handler: async (args, ask) => {
            const plan = await systemZipPlan(realSystems(), {
                file: String(args.file),
                port: optionalText(args.port),
                sha256: optionalText(args.sha256),
                recovery: optionalText(args.recovery),
                stay: args.stay === true,
            });
            const confirm = await consent(ask, optionalText(args.confirm), {
                question: packageQuestion(plan),
                confirm: packageConfirmation(plan),
            });
            return confirm === undefined ? zipPlanRecord(plan) : startSystemZip(plan, confirm);
        },
    },
    {
        name: 'system_shared_folders',
        description:
            'Which folders the two systems of a dual-boot phone share (Linux and Android, over the ext4 partition "shared"). Only reads: needs the phone in Android with "Rooted debugging" or in an open recovery. android says whether the installed Android has the files for it: "none" or "other" (older ones) need system_share_folders with rom. problems names what is in the way.',
        inputSchema: schema({ port: PORT }),
        readOnly: true,
        handler: (args) => systemSharedFolders(realSystems(), { port: optionalText(args.port) }),
    },
    {
        name: 'system_shared_partition',
        description:
            'Whether a dual-boot phone has room for the partition "shared", which system_share_folders needs. Only reads; system_change_shared_partition makes it. Needs the phone in Android with "Rooted debugging" or in an open recovery. Returns the partition table (first and last count in sectors), what Linux has and uses, and the largest size for shared (largestShared, in bytes; missing when the phone has that partition already) that leaves Linux its reserve. With size also the plan: linux and shared as they would be after the cut. There is no default size: show the person the numbers and let them choose. With undo instead what taking shared away would do: linux as it would be, linuxNow (its file system), lost (bytes of files in shared), and brokeOff when an earlier change of the table did not end.',
        inputSchema: schema({
            port: PORT,
            size: {
                type: 'string',
                description: 'How large shared should be, for example "20G" or "5000M".',
            },
            undo: {
                type: 'boolean',
                description: 'Show what taking shared away would do. Not together with size.',
            },
        }),
        readOnly: true,
        handler: (args) => {
            const size = optionalText(args.size);
            if (args.undo === true) {
                if (size !== undefined) throw new UsageError('undo goes without size');
                return systemPartitionWayBack(realSystems(), { port: optionalText(args.port) });
            }
            return systemSharedPartition(realSystems(), {
                port: optionalText(args.port),
                bytes: size === undefined ? undefined : partitionSize(size),
            });
        },
    },
    {
        name: 'system_change_shared_partition',
        description:
            'Make the partition "shared" for the folders two systems of a phone share, or take it away again, as a background job (follow it with system_job). action "make" needs size: Linux gets smaller by that much. action "undo" deletes all files in the shared folders and gives the room back to Linux; it also ends a change that broke off. This writes the partition table of the phone, the only tool that does: a mistake there can cost the phone, and Linux can be lost when the phone loses its power meanwhile. The bench has no backup of Linux: tell the person to save its files first. Only on models where a person has tried it, with 50 % battery, and with the phone in Android with "Rooted debugging" or in an open recovery. The bench refuses when the table changed since the question or something uses the partition. Show the numbers of system_shared_partition first and let the person choose the size; there is no default. When a run fails, pass its error on whole: it says whether the phone may be restarted. The bench asks the person itself: call it without confirm, and a yes/no question appears in front of them. When the client cannot show it, that call returns the question instead: ask the person exactly that, with every consequence, and after their yes call again with its confirm text and its guid. The person never has to type that text.',
        inputSchema: schema(
            {
                action: { type: 'string', enum: ['make', 'undo'] },
                port: PORT,
                size: {
                    type: 'string',
                    description: 'Only for make: how large shared gets, for example "20G".',
                },
                recovery: {
                    type: 'string',
                    description:
                        'The recovery image of the installed Android. Default the one in the newest capture of the phone.',
                },
                guid: { type: 'string', description: 'Only with confirm: the guid of the answer before.' },
                confirm: {
                    type: 'string',
                    description: 'Only after the person said yes to the question this tool returned.',
                },
            },
            ['action'],
        ),
        readOnly: false,
        destructive: true,
        handler: async (args, ask) => {
            const size = optionalText(args.size);
            if ((args.action === 'make') !== (size !== undefined)) {
                throw new UsageError('make needs size, and undo goes without it');
            }
            const plan = await systemPartitionPlan(realSystems(), {
                port: optionalText(args.port),
                bytes: size === undefined ? undefined : partitionSize(size),
                recovery: optionalText(args.recovery),
                guid: optionalText(args.guid),
            });
            const confirm = await consent(ask, optionalText(args.confirm), {
                question: partitionQuestion(plan),
                confirm: partitionConfirmation(plan),
            });
            return confirm === undefined ? partitionPlanRecord(plan) : startPartitionChange(plan, confirm);
        },
    },
    {
        name: 'system_share_folders',
        description:
            'Choose the folders the two systems of a dual-boot phone share, as a background job (follow it with system_job). Starts the recovery once from memory, open for this computer only, writes the choice to the partition "shared" and restarts the phone. With rom, the zip of the installed LineageOS, it also installs or renews the five files Android needs in its system partition; the first time that is necessary. The installer of that zip runs as root: give sha256 when its project names one, take it only from there. Folders that are left out are no longer shared, but their files stay on the partition. The partition is not encrypted: suggest documents only when the person asks for them. Needs an unlocked bootloader, a userdebug build and a kernel with sdcardfs, and refuses otherwise before it changes anything. system_change_shared_partition makes the partition when the phone has none. The bench asks the person itself: call it without confirm, and a yes/no question appears in front of them. When the client cannot show it, that call returns the question instead: ask the person exactly that, with every consequence, and after their yes call again with its confirm text. The person never has to type that text.',
        inputSchema: schema(
            {
                folders: {
                    type: 'array',
                    items: { type: 'string', enum: SHARED_FOLDERS },
                    description: 'all folders to share from now on; empty for none',
                },
                rom: { type: 'string', description: 'path of the zip of the installed Android' },
                sha256: { type: 'string', description: 'the SHA-256 the project of that zip names' },
                recovery: {
                    type: 'string',
                    description:
                        'path of the recovery image of that Android; default the one in rom, then the captured one',
                },
                port: PORT,
                confirm: {
                    type: 'string',
                    description: 'the confirm text of the question, only after the person has said yes',
                },
            },
            ['folders'],
        ),
        readOnly: false,
        destructive: true,
        handler: async (args, ask) => {
            const folders = args.folders as readonly string[];
            const plan = await systemSharedFoldersPlan(realSystems(), {
                folders: chosenFolders(folders.length === 0 ? 'none' : folders.join(',')),
                rom: optionalText(args.rom),
                sha256: optionalText(args.sha256),
                recovery: optionalText(args.recovery),
                port: optionalText(args.port),
            });
            const confirm = await consent(ask, optionalText(args.confirm), {
                question: sharedFoldersQuestion(plan),
                confirm: sharedFoldersConfirmation(plan),
            });
            return confirm === undefined ? sharedFoldersPlanRecord(plan) : startSharedFolders(plan, confirm);
        },
    },
    {
        name: 'system_update_android',
        description:
            'Update the Android of a dual-boot phone that has a Linux in the partition boot and Android in recovery, as a background job (follow it with system_job). Such an Android cannot install its updates itself. Saves the start image of the Linux on this computer, runs the zip of the new LineageOS as root in a recovery started from memory, then writes the Linux back into boot and the new Android into recovery, and reads both back. The data of both systems stays. The bench reads the script of the zip but cannot check the program in it, so without sha256 nothing vouches for the zip: tell the person. Refuses a zip whose script writes anything but the system, boot, dtbo, vbmeta and recovery, an older Android, and a phone with another layout. Not for a phone with one system: that updates itself. Give sha256 when the project of the zip names one; take it only from there. When a run broke off, its error names a saved boot image: call again with that path as boot, and tell the person not to restart the phone before. The bench asks the person itself: call it without confirm, and a yes/no question appears in front of them. When the client cannot show it, that call returns the question instead: ask the person exactly that, with every consequence, and after their yes call again with its confirm text. The person never has to type that text.',
        inputSchema: schema(
            {
                file: { type: 'string', description: 'path of the zip of the new Android' },
                sha256: { type: 'string', description: 'the SHA-256 the project of that zip names' },
                recovery: {
                    type: 'string',
                    description:
                        'path of the recovery image of that Android; default the one in the zip, then the captured one',
                },
                boot: {
                    type: 'string',
                    description: 'path of the saved boot image of the Linux, only after a run that broke off',
                },
                port: PORT,
                confirm: {
                    type: 'string',
                    description: 'the confirm text of the question, only after the person has said yes',
                },
            },
            ['file'],
        ),
        readOnly: false,
        destructive: true,
        handler: async (args, ask) => {
            const plan = await systemUpdateAndroidPlan(realSystems(), {
                file: String(args.file),
                sha256: optionalText(args.sha256),
                recovery: optionalText(args.recovery),
                boot: optionalText(args.boot),
                port: optionalText(args.port),
            });
            const confirm = await consent(ask, optionalText(args.confirm), {
                question: androidUpdateQuestion(plan),
                confirm: androidUpdateConfirmation(plan),
            });
            return confirm === undefined ? updateAndroidPlanRecord(plan) : startUpdateAndroid(plan, confirm);
        },
    },
    {
        name: 'system_offers',
        description:
            'List the mobile operating systems for the phone on the cable, or for a codename. Each has its evidence in words (tested or not: tell the person), its releases, and support: "automatic" can be installed with system_install, "guided" only the way of the project at its url. problems names lists that could not be read.',
        inputSchema: schema({
            codename: {
                type: 'string',
                description: 'Android codename, e.g. fajita; default the phone on the cable',
            },
            port: PORT,
            refresh: { type: 'boolean', description: 'fetch the lists again; else a copy up to an hour old' },
        }),
        readOnly: true,
        handler: (args) =>
            systemOffers(realSystems(), PHONE_MODELS, {
                codename: optionalText(args.codename),
                port: optionalText(args.port),
                refresh: args.refresh === true,
            }),
    },
    {
        name: 'system_plan',
        description:
            'The complete plan of an install on the phone on the cable: steps, what is erased, warnings, evidence and the confirm text. Only reads. Show all of it to the person.',
        inputSchema: schema(RELEASE, ['system']),
        readOnly: true,
        handler: async (args) => planRecord(await choosePlan(realSystems(), planRequest(args))),
    },
    {
        name: 'system_install',
        description:
            'ERASES EVERYTHING ON THE PHONE and installs a system, as a background job (follow it with system_job). The bench asks the person itself: call it with neither dry_run nor confirm, and a yes/no question with the consequences appears in front of them. When the client cannot show it, that call returns the plan instead: then ask the person one plain yes/no question that names what is erased and the warnings, and after their yes call again with its confirm text. The person never has to type that text. Downloads and checks all files before the first write. Only an exactly known phone with an unlocked bootloader is written to; for the Mi 10T Pro xiaomi_unlock unlocks it. The job may wait for the person to press buttons; its progress says so.',
        inputSchema: schema(
            {
                ...RELEASE,
                dry_run: { type: 'boolean', description: 'return the plan and the confirm text only' },
                confirm: {
                    type: 'string',
                    description: 'the confirm text of the plan, only after the person has said yes',
                },
            },
            ['system'],
        ),
        readOnly: false,
        destructive: true,
        handler: async (args, ask) => {
            const backend = realSystems();
            const request = planRequest(args);
            if (args.dry_run === true) return startSystemInstall(backend, { ...request, dry_run: true });
            const chosen = await choosePlan(backend, request);
            // No question that ends in a refusal.
            if (chosen.blocked !== undefined) return planRecord(chosen);
            const confirm = await consent(ask, optionalText(args.confirm), {
                question: installQuestion(chosen.plan, chosen.port),
                confirm: installConfirmation(chosen.plan, chosen.port),
            });
            if (confirm === undefined) return planRecord(chosen);
            return startSystemInstall(backend, { ...request, confirm });
        },
    },
    {
        name: 'system_job',
        description:
            'The state and progress of a system_install, system_zip, system_share_folders or system_update_android job, or the last five. A finished job has the record with every step. "done" means all steps ran, not that the system starts: ask the person to look.',
        inputSchema: schema({ job: { type: 'string', description: 'the job id' } }),
        readOnly: true,
        handler: ({ job }) => jobStatus(systemJobsRoot(), optionalText(job)),
    },
    {
        name: 'system_continue',
        description:
            'Tell a system_install job that the person has done the step it waits at ("Your turn … step N; say when it is done" in its progress). Only after the person said so. With stop the install ends there: use it when the person says that the phone is not as the step says, or that the step did not work.',
        inputSchema: schema(
            {
                job: { type: 'string', description: 'the job id' },
                step: { type: 'integer', description: 'the number of the step the person did' },
                stop: { type: 'boolean', description: 'end the install at this step' },
            },
            ['job', 'step'],
        ),
        readOnly: false,
        handler: ({ job, step, stop }) =>
            continueSystemJob(String(job), Number(step), systemJobsRoot(), stop === true),
    },
    {
        name: 'system_report',
        description:
            'Write the report of an install, without serial numbers, addresses or paths. Sends nothing: it returns the text and a url that opens a new public GitHub issue with it. Show the person the text; only they send it. The outcome is what the person saw on the phone.',
        inputSchema: schema(
            {
                record: { type: 'string', description: 'the record_id of the install; default the newest' },
                outcome: { type: 'string', enum: OUTCOMES },
                comment: { type: 'string', description: "the person's own words" },
                works: { ...CHECKS, description: 'what the person tested and works' },
                broken: { ...CHECKS, description: 'what the person tested and does not work' },
            },
            ['outcome'],
        ),
        readOnly: true,
        handler: (args) =>
            systemReport(realSystems(), {
                record: optionalText(args.record),
                outcome: String(args.outcome),
                comment: optionalText(args.comment),
                works: list(args.works),
                broken: list(args.broken),
            }),
    },
];
