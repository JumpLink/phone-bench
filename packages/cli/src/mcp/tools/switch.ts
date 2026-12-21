// The Switch tools: RCM consoles on USB.
//
// The bench channel, the USB install/export tools and the sys-botbase screen
// and input tools belong to the link slice; none of them is here.
//
// WHY NO TOOL SENDS A PAYLOAD. Injecting one runs code on the console before
// its boot lock-outs, so it stays a command a person runs, like the Xiaomi
// unlock.

import { deviceId } from '@phone-bench/core';
import { deviceRecord, discoverRcmDevices, leaseHolder } from '@phone-bench/host';

import { schema } from '../tool.js';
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
];
