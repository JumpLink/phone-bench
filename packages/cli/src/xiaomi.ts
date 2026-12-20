// The `xiaomi` command of the CLI: what each subcommand does and says.
//
// WHY HERE AND NOT IN main.mts. The Xiaomi flows live in @phone-bench/host;
// this module is the thin layer between the parsed flags and them: it asks
// the terminal questions, prints the records and decides the exit code.
// main.mts only dispatches.
//
// THE EXIT CODES follow the bench's: 0 done, 1 read-only (the plan, or a
// waiting period), 2 refused (a guard, or a step that needs a person).

import {
    bindPhoneSend,
    bindPhoneVerify,
    findDevice,
    isInteractive,
    loginSendCode,
    loginStore,
    loginVerify,
    logout,
    readLine,
    readSecret,
    realFastboot,
    status,
    unlock,
    unlockCheck,
} from '@phone-bench/host';
import type { UnlockCheckRecord } from '@phone-bench/host';

import { EXIT, UsageError } from './options.js';
import type { Options, XiaomiOptions } from './options.js';

/**
 * Runs one `xiaomi` subcommand and returns its exit code.
 *
 * The subcommands that write to the phone ask a person at a terminal:
 * `unlock` needs `--erase-all-data` and the typed phrase, and `login` and
 * `bind-phone` ask for the password and the codes.
 */
export async function runXiaomi(options: Options): Promise<number> {
    const xiaomi = options.xiaomi;
    if (xiaomi === undefined) throw new UsageError('no xiaomi subcommand');
    try {
        switch (xiaomi.command) {
            case 'status':
                return cmdStatus(xiaomi, options.json);
            case 'unlock-check':
                return await cmdUnlockCheck(xiaomi, options.json);
            case 'unlock':
                return await cmdUnlock(xiaomi, options);
            case 'login':
                return await cmdLogin(xiaomi, options.json);
            case 'bind-phone':
                return await cmdBindPhone(xiaomi, options.json);
            case 'logout':
                return cmdLogout(options.json);
            default:
                throw new UsageError(`unknown xiaomi command: ${String(xiaomi.command)}`);
        }
    } catch (error) {
        if (error instanceof UsageError) throw error;
        print(`error: ${error instanceof Error ? error.message : String(error)}`);
        return EXIT.refused;
    }
}

/** Prints a record as JSON or as text. */
function emit(record: Record<string, unknown>, json: boolean, text: (record: Record<string, unknown>) => string): void {
    print(json ? JSON.stringify(record, null, 2) : text(record));
}

function tri(value: boolean | undefined): string {
    return value === undefined ? 'unknown' : value ? 'yes' : 'no';
}

function cmdStatus(options: XiaomiOptions, json: boolean): number {
    const record = status(options.serial, options.product);
    emit(
        {
            serial: record.serial,
            product: record.product,
            unlocked: record.unlocked ?? null,
            secure: record.secure ?? null,
            device_info: record.deviceInfo,
        },
        json,
        (r) => {
            const lines = [
                `${String(r.product)} (${String(r.serial)}): bootloader unlocked: ${tri(record.unlocked)}, ` +
                    `secure: ${tri(record.secure)}`,
            ];
            for (const line of record.deviceInfo) lines.push(`  ${line}`);
            return lines.join('\n');
        },
    );
    return EXIT.ok;
}

async function cmdUnlockCheck(options: XiaomiOptions, json: boolean): Promise<number> {
    if (!options.yes) {
        if (!isInteractive()) {
            throw new UsageError('unlock-check needs --yes when there is no terminal');
        }
        print(
            "If the waiting period is already over, the server's answer is this month's unlock token; " +
                'you are then asked whether to unlock at once, otherwise it is discarded and the real ' +
                'unlock can fail until next month.',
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
    emit(record as unknown as Record<string, unknown>, json, (r) => checkText(r as unknown as UnlockCheckRecord));
    return record.state === 'refused' ? EXIT.readOnly : EXIT.ok;
}

function checkText(record: UnlockCheckRecord): string {
    if (record.state === 'waiting') {
        return `${record.product}: ${record.hours === null ? '?' : record.hours} hours of the waiting period left`;
    }
    if (record.unlocked === true) return `${record.product} is unlocked. ${record.next ?? ''}`;
    if (record.state === 'ready') return `${record.product}: waiting period over. ${record.note ?? ''}`;
    return refusedText(record.product, record);
}

function refusedText(product: string, record: { code: unknown; description: string; hint?: string }): string {
    const line = `${product}: the server refused (code ${String(record.code)}): ${record.description}`;
    return record.hint !== undefined && record.hint !== '' ? `${line}\n  ${record.hint}` : line;
}

function askPhrase(serial: string, product: string): string {
    print(
        "The waiting period is over and the server sent this month's unlock token.\n" +
            `Type exactly 'ERASE ${product}' to unlock ${product} (${serial}) now; this ERASES ALL DATA on it.\n` +
            'Anything else discards the token.',
    );
    return readLine('> ').trim();
}

async function cmdUnlock(options: XiaomiOptions, all: Options): Promise<number> {
    if (!all.dryRun) {
        if (!isInteractive()) throw new UsageError('unlock must be confirmed at a terminal');
        if (!options.eraseAllData) {
            throw new UsageError('unlock erases ALL data on the phone; repeat the command with --erase-all-data');
        }
    }
    const found = findDevice(realFastboot, options.serial, options.product);
    let confirm = '';
    if (!all.dryRun) {
        const phrase = `ERASE ${found.product}`;
        print(
            `This unlocks the bootloader of ${found.product} (${found.serial}) and ERASES ALL DATA on it.\n` +
                `Type exactly '${phrase}' to go on, anything else aborts.`,
        );
        confirm = readLine('> ').trim();
    }
    const record = await unlock({
        serial: found.serial,
        product: found.product,
        zone: options.zone,
        confirm,
        allowPrompt: true,
        saveSession: options.saveSession,
        dryRun: all.dryRun,
    });
    emit(record, all.json, unlockText);
    return record.unlocked === true || record.dry_run === true ? EXIT.ok : EXIT.readOnly;
}

function unlockText(record: Record<string, unknown>): string {
    if (record.dry_run === true) {
        return (
            `dry run for ${String(record.product)} (${String(record.serial)}): ` +
            `${(record.steps as string[]).join(', ')}; erases user data`
        );
    }
    if (record.unlocked === true) return `${String(record.product)} is unlocked. ${String(record.next)}`;
    if (record.state === 'waiting') {
        return `not unlocked: ${record.hours === null ? '?' : String(record.hours)} hours of the waiting period left`;
    }
    return refusedText(String(record.product), record as { code: unknown; description: string; hint?: string });
}

async function cmdLogin(options: XiaomiOptions, json: boolean): Promise<number> {
    if (options.code !== undefined) {
        const code = options.code === '-' ? readLine('') : options.code;
        emit(await loginVerify(code), json, loginText);
        return EXIT.ok;
    }
    if (options.sendCode || (options.captcha !== undefined && options.captcha !== '')) {
        const record = await loginSendCode(options.channel, options.captcha);
        emit(record, json, loginText);
        return record.state === 'captcha' ? EXIT.refused : EXIT.ok;
    }
    if (!isInteractive()) {
        throw new UsageError('xiaomi login asks for the password and needs a terminal');
    }
    const user = readLine('Xiaomi account (ID, e-mail or phone): ').trim();
    const password = readSecret('Password: ');
    if (user === '' || password === '') throw new UsageError('account and password must not be empty');
    const record = loginStore(user, password);
    emit(record, json, (r) => `stored the Xiaomi account in the login keyring (service ${String(r.service)})`);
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

async function cmdBindPhone(options: XiaomiOptions, json: boolean): Promise<number> {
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
        emit(record, json, bindText);
        return record.state === 'bound' ? EXIT.ok : EXIT.refused;
    }
    if (!(options.sendCode || (options.captcha !== undefined && options.captcha !== ''))) {
        throw new UsageError('xiaomi bind-phone needs --send-code or --code');
    }
    if (options.phone === undefined || options.phone === '') {
        throw new UsageError('--send-code needs --phone +49...');
    }
    const record = await bindPhoneSend(options.phone, options.captcha, options.vtoken);
    emit(record, json, bindText);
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

function cmdLogout(json: boolean): number {
    emit(logout(), json, (r) => {
        const lines = [r.removed === true ? `removed ${String(r.path)}` : 'no saved session'];
        lines.push(r.keyring_cleared === true ? 'removed the keyring entry' : 'no keyring entry');
        return lines.join('\n');
    });
    return EXIT.ok;
}
