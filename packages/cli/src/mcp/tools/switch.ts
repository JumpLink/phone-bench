// The Switch tools: RCM consoles on USB, and the console's screen and input
// through sys-botbase.
//
// The bench channel and the USB install/export tools belong to the link
// slice; none of them is here.
//
// WHY NO TOOL SENDS A PAYLOAD. Injecting one runs code on the console before
// its boot lock-outs, so it stays a command a person runs, like the Xiaomi
// unlock.

import { deviceId } from '@phone-bench/core';
import {
    deviceRecord,
    discoverRcmDevices,
    leaseHolder,
    remoteStatus,
    screenshot,
    sendInput,
} from '@phone-bench/host';

import { schema } from '../tool.js';
import type { Tool } from '../tool.js';

/** The console's address: needed once, then remembered. */
const SWITCH_HOST = {
    type: 'string',
    description: "the console's IP or host name; once, then remembered",
} as const;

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
        name: 'switch_remote_status',
        description:
            'Ask sys-botbase on the running console (Atmosphère) for its version, battery percent and the ' +
            "title id of the program in focus. host (the console's IP on the WLAN) is needed once and is " +
            'remembered; no network scan.',
        inputSchema: schema({ host: SWITCH_HOST }),
        readOnly: true,
        handler: (args) => remoteStatus(args.host),
    },
    {
        name: 'switch_screen',
        description:
            'Take a screenshot of the console through sys-botbase and save it as a JPEG; returns its path, ' +
            'size in bytes and width and height. Read the file to see the screen. Fails with a clear error ' +
            'when the console refuses the capture.',
        inputSchema: schema({ host: SWITCH_HOST }),
        readOnly: true,
        handler: (args) => screenshot(args.host),
    },
    {
        name: 'switch_input',
        description:
            "Press buttons or touch the screen of the user's own console under Atmosphère with sys-botbase; " +
            'take switch_screen before and after to verify what happened. Exactly one of: click (button ' +
            'names, one command each, the host waits wait_ms between them), sequence (steps: button, press, release, ' +
            'wait_ms, or stick LEFT|RIGHT with x and y), touch (list of [x, y] taps on 1280x720), hold ' +
            '({x, y, ms}), detach (true: remove the virtual controller). Buttons: A B X Y L R ZL ZR PLUS ' +
            'MINUS DLEFT DUP DRIGHT DDOWN LSTICK RSTICK HOME CAPTURE. Only input is sent, never memory access.',
        inputSchema: schema({
            host: SWITCH_HOST,
            click: { type: 'array', items: { type: 'string' }, minItems: 1 },
            wait_ms: { type: 'integer', minimum: 0, description: 'pause between clicks' },
            sequence: {
                type: 'array',
                minItems: 1,
                items: {
                    type: 'object',
                    properties: {
                        button: { type: 'string' },
                        press: { type: 'string' },
                        release: { type: 'string' },
                        wait_ms: { type: 'integer', minimum: 0 },
                        stick: { type: 'string', enum: ['LEFT', 'RIGHT'] },
                        x: { type: 'integer', minimum: -32768, maximum: 32767 },
                        y: { type: 'integer', minimum: -32768, maximum: 32767 },
                    },
                    additionalProperties: false,
                },
            },
            touch: {
                type: 'array',
                minItems: 1,
                items: { type: 'array', items: { type: 'integer' }, minItems: 2, maxItems: 2 },
            },
            hold: {
                type: 'object',
                properties: {
                    x: { type: 'integer' },
                    y: { type: 'integer' },
                    ms: { type: 'integer' },
                },
                required: ['x', 'y', 'ms'],
                additionalProperties: false,
            },
            detach: { type: 'boolean' },
        }),
        readOnly: false,
        handler: (args) => sendInput(args),
    },
];
