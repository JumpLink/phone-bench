// The Xiaomi tools. The one that unlocks erases the phone, so it asks the
// person first, or wants a text that only its own plan shows. No tool takes or returns a password, a token
// or a code it was given.

import { ZONES, unlockQuestion } from '@phone-bench/core';
import {
    bindPhoneSend,
    bindPhoneVerify,
    loginSendCode,
    loginVerify,
    status,
    statusRecord,
    unlockByCall,
    unlockCheck,
} from '@phone-bench/host';

import { notConfirmed } from '../../ask.js';
import { optionalText as text, schema } from '../tool.js';
import type { Tool } from '../tool.js';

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
            "Ask Xiaomi's unlock server how many hours of the waiting period are left. Logs in with PHONE_BENCH_XIAOMI_USER/PASSWORD from the server's environment, the login keyring (stored once by the person with `phone-bench xiaomi login`) or a saved session; never takes or returns a password. Never stages or unlocks the phone; xiaomi_unlock does. If the waiting period is over, the server's answer is this month's unlock token. This call keeps it in a private file for xiaomi_unlock and never returns it, but it works only until the phone restarts, so accept_token_burn must be true.",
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
        name: 'xiaomi_unlock',
        description:
            'Unlock the bootloader of the Xiaomi phone. ERASES ALL DATA on it. The bench asks the person itself: without confirm a yes/no question with the consequences appears in front of them. When the client cannot show it, nothing changes and the plan with a confirm text comes back: then ask the person one plain yes/no question that names the consequences, and call again with that text after their yes. The person never has to type it. After a yes it restarts the phone from Android into fastboot if needed, logs in like xiaomi_unlock_check, gets the token, unlocks, waits until the phone says so (confirmed) and starts it. Takes up to two minutes. After an error leave the phone in fastboot and call again: the token is kept, but only works until the phone restarts. If the login needs a second step, use xiaomi_login_send_code and xiaomi_login_verify, then call again.',
        inputSchema: schema(
            {
                serial: { type: 'string' },
                product: { type: 'string', description: 'default apollo' },
                zone: { type: 'string', enum: Object.keys(ZONES) },
                confirm: {
                    type: 'string',
                    description: 'the confirm text of the plan, only after the person said yes',
                },
                again: {
                    type: 'boolean',
                    description:
                        'ask the server for another token although one is kept; only when the phone refuses it',
                },
            },
            [],
        ),
        readOnly: false,
        destructive: true,
        handler: async (args, ask) => {
            const call = {
                serial: text(args.serial),
                product: text(args.product),
                zone: text(args.zone),
                newToken: args.again === true,
            };
            const confirm = text(args.confirm);
            if (confirm !== undefined) return unlockByCall({ ...call, confirm });
            const plan = await unlockByCall(call);
            if (ask === undefined) return plan;
            if (!(await ask(unlockQuestion(String(plan.product))))) throw notConfirmed();
            return unlockByCall({ ...call, confirm: String(plan.confirm) });
        },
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
