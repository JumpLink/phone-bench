// The Switch tools: RCM consoles on USB, the boot choice and its queue, the data
// inventory and the error-code explanations.
//
// The bench channel, the USB install/export tools and the sys-botbase screen
// and input tools belong to the link slice; none of them is here.
//
// WHY NO TOOL SENDS A PAYLOAD. Injecting one runs code on the console before
// its boot lock-outs, so it stays a command a person runs, like the Xiaomi
// unlock.

import { deviceId, diagnosisRecord } from '@phone-bench/core';
import {
    BOOT_TARGETS,
    clearBootQueue,
    deviceRecord,
    discoverRcmDevices,
    inventoryRecord,
    leaseHolder,
    readBootQueue,
    switchBoot,
} from '@phone-bench/host';

import { optionalText, schema } from '../tool.js';
import type { Tool } from '../tool.js';

export const switchTools: readonly Tool[] = [
    {
        name: 'scan',
        description: 'List Nintendo Switch consoles in RCM mode on USB (0955:7321) and who leases them.',
        inputSchema: schema(),
        readOnly: true,
        handler: () => ({
            devices: discoverRcmDevices().map((device) => ({
                ...deviceRecord(device),
                lease: leaseHolder(deviceId(device)),
            })),
        }),
    },
    {
        name: 'inventory',
        description: 'List the registered local Switch backups and external tools and whether they exist.',
        inputSchema: schema(),
        readOnly: true,
        handler: () => inventoryRecord(),
    },
    {
        name: 'diagnose',
        description: 'Explain a known Switch error code (e.g. 2002-2629) without touching USB or storage.',
        inputSchema: schema({ code: { type: 'string' } }, ['code']),
        readOnly: true,
        handler: (args) => diagnosisRecord(String(args.code)),
    },
    {
        name: 'boot_queue',
        description:
            'What hekate does on the next RCM visits (one line each); an empty queue means the hekate menu.',
        inputSchema: schema(),
        readOnly: true,
        handler: () => readBootQueue(),
    },
    {
        name: 'boot_queue_clear',
        description: 'Empty the RCM queue, so the next jig restart opens the hekate menu.',
        inputSchema: schema(),
        readOnly: false,
        handler: () => clearBootQueue(),
    },
    {
        name: 'switch_boot',
        description:
            'Send the Switch to its next boot target: the hekate ini entry with id=ID, the SD card as USB ' +
            'mass storage (ums) or the hekate menu. Warm-reboots a running Linux over SSH (unsaved work on ' +
            'it is lost), otherwise queues the choice for the next RCM visit (queue_only always queues). ' +
            'Refuses the reboot while a root_install job runs.',
        inputSchema: schema(
            {
                target: { type: 'string', enum: BOOT_TARGETS },
                id: { type: 'string', description: 'ini id=, at most 7 characters' },
                queue_only: { type: 'boolean' },
            },
            ['target'],
        ),
        readOnly: false,
        handler: (args) =>
            switchBoot(String(args.target), optionalText(args.id), {
                queueOnly: args.queue_only === true,
            }),
    },
];
