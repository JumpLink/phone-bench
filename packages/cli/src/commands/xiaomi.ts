// The `xiaomi` command of the CLI: what each subcommand does and says.
//
// WHY HERE AND NOT IN main.mts. The Xiaomi flows live in @phone-bench/host;
// this module is the thin layer between the parsed flags and them: it asks
// the terminal questions, prints the records and decides the exit code.
// main.mts only dispatches.
//
// THE EXIT CODES follow the bench's: 0 done, 1 read-only (the plan, or a
// waiting period), 2 refused (a guard, or a step that needs a person).

import type { CommandModule } from 'yargs';

import {
    bindPhoneSend,
    bindPhoneVerify,
    DEFAULT_PRODUCT,
    locatePhone,
    isInteractive,
    loginSendCode,
    loginStore,
    loginVerify,
    logout,
    readLine,
    readSecret,
    restartIntoFastboot,
    status,
    statusRecord,
    unlock,
    unlockCheck,
} from '@phone-bench/host';
import type { UnlockCheckRecord } from '@phone-bench/host';

import { UsageError, _ } from '@phone-bench/core';

import { command, emit, jsonOption } from '../command.js';
import { EXIT } from '../exit.js';

interface JsonOption {
    readonly json: boolean;
}
interface PhoneOptions extends JsonOption {
    readonly serial?: string;
    readonly product?: string;
}
export interface CheckOptions extends PhoneOptions {
    readonly zone?: string;
    readonly yes: boolean;
    readonly saveSession: boolean;
}
export interface UnlockFlags extends PhoneOptions {
    readonly zone?: string;
    readonly saveSession: boolean;
    readonly eraseAllData: boolean;
    readonly newToken: boolean;
    readonly dryRun: boolean;
}
interface CodeOptions extends JsonOption {
    readonly sendCode: boolean;
    readonly channel?: 'sms' | 'email';
    readonly code?: string;
    readonly captcha?: string;
}
interface BindOptions extends CodeOptions {
    readonly emailCode?: string;
    readonly phone?: string;
    readonly vtoken?: string;
    readonly replace: boolean;
}

function tri(value: boolean | undefined): string {
    return value === undefined ? 'unknown' : value ? 'yes' : 'no';
}

function cmdStatus(options: PhoneOptions): number {
    const record = status(options.serial, options.product);
    emit(statusRecord(record), options.json, (r) => {
        const lines = [
            `${String(r.product)} (${String(r.serial)}): bootloader unlocked: ${tri(record.unlocked)}, ` +
                `secure: ${tri(record.secure)}`,
        ];
        for (const line of record.deviceInfo) lines.push(`  ${line}`);
        return lines.join('\n');
    });
    return EXIT.ok;
}

/** The guards of `unlock-check`: without a terminal, --yes is the consent. */
export function unlockCheckGuard(options: CheckOptions, interactive: boolean = isInteractive()): void {
    if (!options.yes && !interactive) {
        throw new UsageError('unlock-check needs --yes when there is no terminal');
    }
}

/** The guards of `unlock`: a dry run is free, anything else needs a person and the flag. */
export function unlockGuard(options: UnlockFlags, interactive: boolean = isInteractive()): void {
    if (options.dryRun) return;
    if (!interactive) throw new UsageError('unlock must be confirmed at a terminal');
    if (!options.eraseAllData) {
        throw new UsageError('unlock erases ALL data on the phone; repeat the command with --erase-all-data');
    }
}

async function cmdUnlockCheck(options: CheckOptions): Promise<number> {
    unlockCheckGuard(options);
    if (!options.yes) {
        console.log(
            "If the waiting period is already over, the server's answer is this month's unlock token; " +
                'you are then asked whether to unlock at once. Otherwise it is saved for `xiaomi unlock`, ' +
                'but it works only until the phone restarts, and the next one can take until next month.',
        );
        const answer = readLine('Ask the server anyway? [y/N] ').trim().toLowerCase();
        if (!['y', 'yes', 'j', 'ja'].includes(answer)) return EXIT.readOnly;
    }
    const interactive = isInteractive();
    const record = await unlockCheck({
        serial: options.serial,
        product: options.product,
        zone: options.zone,
        allowPrompt: true,
        saveSession: options.saveSession,
        acceptTokenBurn: true,
        confirm: interactive ? askPhrase : undefined,
    });
    emit(record as unknown as Record<string, unknown>, options.json, (r) =>
        checkText(r as unknown as UnlockCheckRecord),
    );
    return record.state === 'refused' ? EXIT.readOnly : EXIT.ok;
}

function checkText(record: UnlockCheckRecord): string {
    if (record.state === 'waiting') {
        return `${record.product}: ${record.hours === null ? '?' : record.hours} hours of the waiting period left`;
    }
    if (record.unlocked === true) return unlockText(record as unknown as Record<string, unknown>);
    if (record.state === 'ready') return `${record.product}: waiting period over. ${record.note ?? ''}`;
    return refusedText(record.product, record);
}

interface Refused {
    readonly code: unknown;
    readonly description: string;
    readonly hint?: string;
    readonly note?: string;
}

function refusedText(product: string, record: Refused): string {
    const line = `${product}: the server refused (code ${String(record.code)}): ${record.description}`;
    return [line, record.hint, record.note].filter(Boolean).join('\n  ');
}

function askPhrase(serial: string, product: string): string {
    console.log(
        "The waiting period is over and the server sent this month's unlock token.\n" +
            `Type exactly 'ERASE ${product}' to unlock ${product} (${serial}) now; this ERASES ALL DATA on it.\n` +
            'With anything else nothing happens, and the token stays saved for `xiaomi unlock`.',
    );
    return readLine('> ').trim();
}

async function cmdUnlock(options: UnlockFlags): Promise<number> {
    unlockGuard(options);
    const found = await locatePhone(options.product ?? DEFAULT_PRODUCT, options.serial);
    let confirm = '';
    if (options.dryRun) {
        if (found.link === 'adb') {
            emit(
                { dry_run: true, ...found, steps: ['restart into fastboot', 'unlock'] },
                options.json,
                unlockText,
            );
            return EXIT.ok;
        }
    } else {
        const phrase = `ERASE ${found.product}`;
        console.log(
            `This unlocks the bootloader of ${found.product} (${found.serial}) and ERASES ALL DATA on it.\n` +
                `Type exactly '${phrase}' to go on, anything else aborts.`,
        );
        confirm = readLine('> ').trim();
        if (confirm !== phrase) throw new UsageError('not confirmed; nothing was changed');
        if (found.link === 'adb') console.error('Restarting the phone into fastboot…');
        await restartIntoFastboot(found);
        console.error('Asking the unlock server…');
    }
    const record = await unlock({
        serial: found.serial,
        product: found.product,
        zone: options.zone,
        confirm,
        allowPrompt: true,
        saveSession: options.saveSession,
        dryRun: options.dryRun,
        newToken: options.newToken,
    });
    emit(record, options.json, unlockText);
    return record.unlocked === true || record.dry_run === true ? EXIT.ok : EXIT.readOnly;
}

function unlockText(record: Record<string, unknown>): string {
    if (record.dry_run === true) {
        return (
            `dry run for ${String(record.product)} (${String(record.serial)}): ` +
            `${(record.steps as string[]).join(', ')}; erases user data`
        );
    }
    if (record.unlocked === true) {
        const state = record.confirmed === true ? 'is unlocked' : 'took the token';
        return `${String(record.product)} ${state}. ${String(record.next)}`;
    }
    if (record.state === 'waiting') {
        return `not unlocked: ${record.hours === null ? '?' : String(record.hours)} hours of the waiting period left`;
    }
    return refusedText(String(record.product), record as unknown as Refused);
}

async function cmdLogin(options: CodeOptions): Promise<number> {
    if (options.code !== undefined) {
        const code = options.code === '-' ? readLine('') : options.code;
        emit(await loginVerify(code), options.json, loginText);
        return EXIT.ok;
    }
    if (options.sendCode || (options.captcha !== undefined && options.captcha !== '')) {
        const record = await loginSendCode(options.channel, options.captcha);
        emit(record, options.json, loginText);
        return record.state === 'captcha' ? EXIT.refused : EXIT.ok;
    }
    if (!isInteractive()) {
        throw new UsageError('xiaomi login asks for the password and needs a terminal');
    }
    const user = readLine('Xiaomi account (ID, e-mail or phone): ').trim();
    const password = readSecret('Password: ');
    if (user === '' || password === '') throw new UsageError('account and password must not be empty');
    const record = loginStore(user, password);
    emit(
        record,
        options.json,
        (r) => `stored the Xiaomi account in the login keyring (service ${String(r.service)})`,
    );
    return EXIT.ok;
}

function loginText(record: Record<string, unknown>): string {
    if (record.state === 'logged_in') {
        return `logged in; session saved to ${String(record.session_file)} (mode 0600)`;
    }
    if (record.state === 'captcha') {
        return (
            `Xiaomi asks for a CAPTCHA before sending the code.\n  image: ${String(record.captcha_image ?? '-')}\n` +
            `  URL: ${String(record.captcha_url ?? '-')}\n  ${String(record.next)}`
        );
    }
    return (
        `code sent by ${String(record.channel)} (${String(record.target ?? 'target not shown')}); ` +
        `valid for about ${Math.floor(Number(record.expires_in) / 60)} minutes. Next: ${String(record.next)}`
    );
}

export async function cmdBindPhone(options: BindOptions): Promise<number> {
    if (options.code !== undefined || options.emailCode !== undefined) {
        const code = options.code === '-' ? readLine('') : options.code;
        const record = await bindPhoneVerify(
            code,
            options.phone,
            options.replace,
            options.emailCode,
            options.captcha,
            options.channel,
        );
        emit(record, options.json, bindText);
        return record.state === 'bound' ? EXIT.ok : EXIT.refused;
    }
    if (!(options.sendCode || (options.captcha !== undefined && options.captcha !== ''))) {
        throw new UsageError('xiaomi bind-phone needs --send-code or --code');
    }
    if (options.phone === undefined || options.phone === '') {
        throw new UsageError('--send-code needs --phone +49...');
    }
    const record = await bindPhoneSend(options.phone, options.captcha, options.vtoken);
    emit(record, options.json, bindText);
    return record.state === 'captcha' ? EXIT.refused : EXIT.ok;
}

function bindText(record: Record<string, unknown>): string {
    if (record.state === 'bound') return `phone ${String(record.phone)} is bound to the Xiaomi account`;
    if (record.state === 'captcha') {
        return (
            `Xiaomi wants a check before it sends the code (result code ${String(record.code)}, ` +
            `type ${String(record.captcha_type)}).\n  image: ${String(record.captcha_image ?? '-')}\n` +
            `  URL: ${String(record.captcha_url ?? '-')}\n  ${String(record.next)}`
        );
    }
    if (record.state === 'identity_code_sent') {
        return (
            `Xiaomi wants an identity check first: a code went by ${String(record.channel)}, valid for about ` +
            `${Math.floor(Number(record.expires_in) / 60)} minutes. Next: ${String(record.next)}`
        );
    }
    if (record.state === 'identity_captcha') {
        return (
            'Xiaomi wants an identity check first and a CAPTCHA before it sends the code.\n' +
            `  image: ${String(record.captcha_image ?? '-')}\n  URL: ${String(record.captcha_url ?? '-')}\n` +
            `  ${String(record.next)}`
        );
    }
    return (
        `code sent to ${String(record.phone)}; valid for about ${Math.floor(Number(record.expires_in) / 60)} ` +
        `minutes. Next: ${String(record.next)}`
    );
}

function cmdLogout({ json }: JsonOption): number {
    emit(logout(), json, (r) => {
        const lines = [r.removed === true ? `removed ${String(r.path)}` : 'no saved session'];
        lines.push(r.keyring_cleared === true ? 'removed the keyring entry' : 'no keyring entry');
        return lines.join('\n');
    });
    return EXIT.ok;
}

const phoneOptions = {
    json: jsonOption(),
    serial: { type: 'string', describe: _('the fastboot serial, with more than one phone attached') },
    product: { type: 'string', describe: _('the fastboot product (default: apollo)') },
} as const;
const accountOptions = {
    zone: { type: 'string', describe: _('the unlock server zone (default: from the account)') },
    'save-session': { type: 'boolean', default: false, describe: _('keep the login in a private file') },
} as const;
const codeOptions = {
    json: jsonOption(),
    'send-code': { type: 'boolean', default: false, describe: _('have Xiaomi send a code') },
    channel: { choices: ['sms', 'email'] as const, describe: _('where the code goes') },
    code: { type: 'string', describe: _('the code that came; - reads it from stdin') },
    captcha: { type: 'string', describe: _('the text a person read from the CAPTCHA picture') },
} as const;

const subcommands = [
    command({
        name: 'status',
        describe: _('read the phone in fastboot; changes nothing'),
        options: phoneOptions,
        run: cmdStatus,
    }),
    command({
        name: 'unlock-check',
        describe: _('ask the server how long the waiting period still runs'),
        options: {
            ...phoneOptions,
            ...accountOptions,
            yes: {
                type: 'boolean',
                default: false,
                describe: _("accept that a finished wait spends this month's token"),
            },
        },
        run: cmdUnlockCheck,
    }),
    command({
        name: 'unlock',
        describe: _('unlock the bootloader; ERASES ALL DATA, a person confirms at a terminal'),
        options: {
            ...phoneOptions,
            ...accountOptions,
            'erase-all-data': {
                type: 'boolean',
                default: false,
                describe: _('accept that the phone is erased'),
            },
            'new-token': {
                type: 'boolean',
                default: false,
                describe: _('ask the server again although a token is saved'),
            },
            'dry-run': { type: 'boolean', default: false, describe: _('print the plan and stop') },
        },
        run: cmdUnlock,
    }),
    command({
        name: 'login',
        describe: _('store the account in the login keyring, or log in with a code'),
        options: codeOptions,
        run: cmdLogin,
    }),
    command({
        name: 'bind-phone',
        describe: _('bind a phone number to the Xiaomi account'),
        options: {
            ...codeOptions,
            'email-code': {
                type: 'string',
                describe: _('the code of the identity check, from the recovery e-mail'),
            },
            phone: { type: 'string', describe: _('the number, international, e.g. +49...') },
            vtoken: { type: 'string', describe: _("the result of Xiaomi's slider check (fallback)") },
            replace: {
                type: 'boolean',
                default: false,
                describe: _('replace the number already on the account'),
            },
        },
        run: cmdBindPhone,
    }),
    command({
        name: 'logout',
        describe: _('delete the saved session and the keyring entry'),
        options: { json: jsonOption() },
        run: cmdLogout,
    }),
];

export const xiaomiCommands: CommandModule[] = [
    {
        command: 'xiaomi',
        describe: _('the Xiaomi account and the bootloader unlock'),
        builder: (yargs) => yargs.command(subcommands).demandCommand(1),
        handler: () => undefined,
    },
];
