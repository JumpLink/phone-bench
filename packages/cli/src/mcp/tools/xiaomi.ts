// The Xiaomi tools. There is none that unlocks: that erases the phone, so a
// person confirms it at a terminal. No tool takes or returns a password, a
// token or a code it was given.

import { ZONES } from '@phone-bench/core';
import {
    bindPhoneSend,
    bindPhoneVerify,
    loginSendCode,
    loginVerify,
    status,
    statusRecord,
    unlockCheck,
} from '@phone-bench/host';

import { schema } from '../tool.js';
import type { Tool } from '../tool.js';

/** An optional text argument; an empty one counts as missing. */
const text = (value: unknown): string | undefined =>
    value === undefined || value === null || value === '' ? undefined : String(value);

export const xiaomiTools: readonly Tool[] = [
    {
        name: 'xiaomi_status',
        description:
            "Read the Xiaomi phone's bootloader state over fastboot (default product apollo, the Mi 10T Pro): unlocked, secure, oem device-info. Writes nothing; other fastboot devices only answer getvar product.",
        inputSchema: schema(
            { serial: { type: 'string' }, product: { type: 'string', description: 'default apollo' } },
            [],
        ),
        readOnly: true,
        handler: (args) => statusRecord(status(text(args.serial), text(args.product))),
    },
    {
        name: 'xiaomi_unlock_check',
        description:
            "Ask Xiaomi's unlock server how many hours of the waiting period are left. Logs in with PHONE_BENCH_XIAOMI_USER/PASSWORD from the server's environment, the login keyring (stored once by the person with `phone-bench xiaomi login`) or a saved session; never takes or returns a password. Never stages or unlocks the phone, which has no MCP tool on purpose (it erases all data; use the CLI). If the waiting period is over, the server's answer is this month's unlock token and this call discards it, so accept_token_burn must be true.",
        inputSchema: schema(
            {
                serial: { type: 'string' },
                product: { type: 'string', description: 'default apollo' },
                zone: { type: 'string', enum: Object.keys(ZONES) },
                accept_token_burn: { type: 'boolean' },
            },
            ['accept_token_burn'],
        ),
        readOnly: false,
        handler: (args) =>
            unlockCheck({
                serial: text(args.serial),
                product: text(args.product),
                zone: text(args.zone),
                allowPrompt: false,
                acceptTokenBurn: args.accept_token_burn === true,
            }),
    },
    {
        name: 'xiaomi_login_send_code',
        description:
            "Start a Xiaomi login that needs a second step: log in with the keyring/environment credentials (never takes or returns a password) and have Xiaomi send a code by SMS or e-mail. Returns the masked target and keeps the half-finished login for ten minutes; finish with xiaomi_login_verify. state 'captcha' means a person must read captcha_image and call again with captcha; never guess it. If Xiaomi asks for no second step, the session is saved at once (state logged_in).",
        inputSchema: schema(
            {
                channel: { type: 'string', enum: ['sms', 'email'] },
                captcha: { type: 'string', description: 'the CAPTCHA text a person read' },
            },
            [],
        ),
        readOnly: false,
        handler: (args) =>
            loginSendCode(text(args.channel) as 'sms' | 'email' | undefined, text(args.captcha)),
    },
    {
        name: 'xiaomi_login_verify',
        description:
            'Finish the pending Xiaomi login with the one-time code from SMS or e-mail; saves the session (passToken, mode 0600) that xiaomi_unlock_check then uses. Returns no secret.',
        inputSchema: schema({ code: { type: 'string' } }, ['code']),
        readOnly: false,
        handler: (args) => loginVerify(String(args.code)),
    },
    {
        name: 'xiaomi_bind_phone_send',
        description:
            "Bind a phone number to the saved Xiaomi session (unlock code 20041), step one: have Xiaomi send an SMS (this sends a real text). state 'captcha' means a person must read captcha_image (the picture check is enough, case-sensitive) and call again with captcha; never guess it. Xiaomi can say 'sent' without an SMS arriving. Needs a saved session (xiaomi_login_*). Returns the masked number, no secret.",
        inputSchema: schema(
            {
                phone: { type: 'string', description: 'international form, +49...' },
                captcha: { type: 'string', description: 'the CAPTCHA text a person read' },
            },
            ['phone'],
        ),
        readOnly: false,
        handler: (args) => bindPhoneSend(String(args.phone), text(args.captcha)),
    },
    {
        name: 'xiaomi_bind_phone_verify',
        description:
            "Bind a phone number, step two: hand in the SMS code (the number is remembered from the send step). Changes the account. If state is 'identity_code_sent', Xiaomi mailed a code to the recovery address: call again with code and email_code. On 70014 the SMS code is wrong or expired; send a new one. Returns no secret.",
        inputSchema: schema(
            {
                code: { type: 'string', description: 'the SMS code' },
                email_code: { type: 'string', description: "the identity check's e-mail code" },
                phone: { type: 'string', description: 'only if no send step ran' },
                captcha: { type: 'string', description: 'CAPTCHA text of the identity step' },
            },
            ['code'],
        ),
        readOnly: false,
        handler: (args) =>
            bindPhoneVerify(
                text(args.code),
                text(args.phone),
                false,
                text(args.email_code),
                text(args.captcha),
            ),
    },
];
