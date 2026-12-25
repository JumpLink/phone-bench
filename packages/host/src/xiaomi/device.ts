// The Xiaomi flows: credentials, login, the unlock check and the phone bind.
//
// WHY A CONTEXT OBJECT. The Python prototype's tests replace module
// functions (`obtain_service`, `UnlockApi`, `_fastboot`, …) with mocks.
// TypeScript modules cannot be patched like that, so every seam the tests
// need is a field of `DeviceContext`, and a test passes its own. The
// production defaults are the real phone, the real network and the real
// lease.
//
// THE RULES THAT DO NOT BEND (tools/phone-bench/PORTING-NOTES.md):
// credentials never come from an argument and are never logged; the only
// write to the phone is `stage` + `oem unlock`, and a restart, after the exact phrase
// `ERASE <product>`; `unlock-check` without a terminal needs `--yes` and only
// keeps the token it may get; the MCP tool wants a text that names the serial.

import GLib from 'gi://GLib';
import { writeSync } from 'node:fs';

import {
    CODE_WRONG_TICKET,
    XiaomiError,
    confirmationPhrase,
    interpret,
    maskPhone,
    onAccountHost,
    phoneForServer,
    zoneForRegion,
} from '@phone-bench/core';
import type { UnlockResult } from '@phone-bench/core';

import {
    CaptchaRequired,
    PassportApi,
    PassportCaptcha,
    PassportError,
    PassportIdentity,
    SecondStepRequired,
    UnlockApi,
    accountRegion,
    deletePending,
    identityVerification,
    loadPending,
    openService,
    passwordLogin,
    savePending,
    Verification,
} from './account.js';
import type { Channel, HttpFactory, ServiceSession, XiaomiSession } from './account.js';
import { Http } from './http.js';
import {
    DEFAULT_PRODUCT,
    LEASE_ID,
    XiaomiDeviceError,
    findDevice,
    readDeviceToken,
    stageAndUnlock,
    status as phoneStatus,
    truthy,
} from './fastboot.js';
import type { XiaomiStatus } from './fastboot.js';
import { fastbootSerials, getvar, realFastboot } from '../fastboot.js';
import type { Fastboot } from '../fastboot.js';
import { KEYRING_SERVICE, keyringClear, keyringCredentials, keyringStore } from './keyring.js';
import { deviceLease } from '../lease.js';
import type { Lease } from '../lease.js';
import {
    deleteBindPending,
    loadBindPending,
    loadSession,
    saveBindPending,
    saveCaptcha,
    saveSession,
    sessionPath,
    deleteSession,
} from './session.js';
import { dropUnlockToken, loadUnlockToken, saveUnlockToken, unlockTokenPath } from './unlock-token.js';
import { realClock } from '../systems/seams.js';
import { isInteractive, readLine, readSecret } from '../terminal.js';

/** The environment variable with the account name. */
export const ENV_USER = 'PHONE_BENCH_XIAOMI_USER';
/** The environment variable with the password. */
export const ENV_PASSWORD = 'PHONE_BENCH_XIAOMI_PASSWORD';

/** The unlock API calls the flows make; `UnlockApi` is the real one. */
export interface UnlockApiLike {
    deviceClear(product: string): Promise<Record<string, unknown>>;
    ahaUnlock(product: string, deviceToken: string): Promise<Record<string, unknown>>;
}

/** The seams a test replaces; every field has a production default. */
export interface DeviceContext {
    readonly fastboot: Fastboot;
    readonly httpFactory: HttpFactory;
    readonly lease: (deviceId: string, purpose: string) => Lease;
    readonly obtainService: (
        allowPrompt: boolean,
        save: boolean,
        httpFactory: HttpFactory,
    ) => Promise<{
        session: XiaomiSession;
        service: ServiceSession;
    }>;
    readonly region: typeof accountRegion;
    readonly unlockTokenPath: () => string;
    readonly sleep: (ms: number) => Promise<void>;
    readonly unlockApi: new (
        zone: string,
        service: ServiceSession,
        httpFactory: HttpFactory,
    ) => UnlockApiLike;
}

/** The production seams. */
export function defaultContext(): DeviceContext {
    return {
        fastboot: realFastboot,
        httpFactory: () => new Http(),
        lease: deviceLease,
        obtainService,
        region: accountRegion,
        unlockTokenPath,
        sleep: realClock.sleep,
        unlockApi: UnlockApi,
    };
}

function withContext(context: Partial<DeviceContext>): DeviceContext {
    return { ...defaultContext(), ...context };
}

/** The account name and password, from the environment, the keyring or a prompt. */
export async function credentials(allowPrompt: boolean): Promise<[string, string] | undefined> {
    const user = GLib.getenv(ENV_USER);
    const password = GLib.getenv(ENV_PASSWORD);
    if (user !== null && user !== '' && password !== null && password !== '') return [user, password];
    const stored = keyringCredentials();
    if (stored !== undefined) return stored;
    if (!allowPrompt || !isInteractive()) return undefined;
    return [readLine('Xiaomi account (ID, e-mail or phone): ').trim(), readSecret('Password: ')];
}

/** Whether a login could get credentials without a terminal. */
export function credentialsAvailable(allowPrompt: boolean): boolean {
    const user = GLib.getenv(ENV_USER);
    const password = GLib.getenv(ENV_PASSWORD);
    return (
        (user !== null && user !== '' && password !== null && password !== '') ||
        keyringCredentials() !== undefined ||
        (allowPrompt && isInteractive())
    );
}

/**
 * A session and its service session: a saved session first, then a password login.
 *
 * A login that needed a second step always writes the session file: a
 * second step on every run would mean an SMS per run.
 */
export async function obtainService(
    allowPrompt: boolean,
    save: boolean,
    httpFactory: HttpFactory = () => new Http(),
): Promise<{ session: XiaomiSession; service: ServiceSession }> {
    const session = loadSession();
    if (session !== undefined) {
        try {
            return { session, service: await openService(session, httpFactory) };
        } catch (error) {
            if (!(error instanceof XiaomiError)) throw error;
            if (!credentialsAvailable(allowPrompt)) throw error;
        }
    }
    const given = await credentials(allowPrompt);
    if (given === undefined) {
        throw new XiaomiError(
            `no Xiaomi credentials: run \`phone-bench xiaomi login\` once, set ${ENV_USER} and ${ENV_PASSWORD}, ` +
                'or run at a terminal',
        );
    }
    const hadSession = session !== undefined;
    let fresh: XiaomiSession;
    let keep = save;
    try {
        fresh = await passwordLogin(given[0], given[1], httpFactory);
    } catch (error) {
        if (!(error instanceof SecondStepRequired)) throw error;
        if (!(allowPrompt && isInteractive())) {
            throw new XiaomiError(
                'Xiaomi account asks for a second step (SMS or e-mail code). Without a terminal: ' +
                    '`phone-bench xiaomi login --send-code`, then `phone-bench xiaomi login --code CODE`',
            );
        }
        fresh = await verifyAtTerminal(error.verification);
        keep = true;
    }
    if (keep || hadSession) saveSession(fresh);
    return { session: fresh, service: await openService(fresh, httpFactory) };
}

/** The label of a second-step option. */
export function channelLabel(option: { channel: string; target?: string }): string {
    const kind = option.channel === 'sms' ? 'SMS' : 'e-mail';
    return `${kind} (${option.target ?? 'target not shown'})`;
}

/** Picks a channel: the given one, or the first Xiaomi offers. Never asks. */
function choose(
    options: readonly { channel: Channel; target?: string }[],
    channel: Channel | undefined,
): { channel: Channel; target?: string } {
    if (channel !== undefined) {
        const found = options.find((option) => option.channel === channel);
        if (found === undefined) {
            throw new XiaomiError(
                `Xiaomi does not offer ${channel} for this login, only ${options.map((o) => o.channel).join(', ')}`,
            );
        }
        return found;
    }
    return options[0] as { channel: Channel; target?: string };
}

/** At a terminal: asks where the code should go when Xiaomi offers more than one way. */
function ask(options: readonly { channel: Channel; target?: string }[]): {
    channel: Channel;
    target?: string;
} {
    printToStderr('Xiaomi wants a second step. Where should the code go?');
    options.forEach((option, index) => printToStderr(`  ${index + 1}) ${channelLabel(option)}`));
    const answer = readLine('Choice [1]: ').trim() || '1';
    const number = Number(answer);
    if (!Number.isInteger(number) || number < 1 || number > options.length) {
        throw new XiaomiError('no such choice');
    }
    return options[number - 1] as { channel: Channel; target?: string };
}

function printToStderr(text: string): void {
    writeSync(2, `${text}\n`);
}

/**
 * Picks a channel, has the code sent and asks for it; returns the session.
 *
 * A CAPTCHA is never guessed: the picture is saved for a person to read,
 * and the text they type is the answer.
 */
export async function verifyAtTerminal(
    verification: Verification,
    channel?: Channel,
): Promise<XiaomiSession> {
    const options = await verification.options();
    const option = channel === undefined && options.length > 1 ? ask(options) : choose(options, channel);
    let captcha = '';
    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            await verification.sendCode(option.channel, captcha);
            break;
        } catch (error) {
            if (!(error instanceof CaptchaRequired)) throw error;
            printToStderr(captchaMessage(error));
            captcha = readLine('CAPTCHA text (empty aborts): ').trim();
            if (captcha === '') throw new XiaomiError('aborted at the CAPTCHA');
            if (attempt === 2) throw new XiaomiError('the CAPTCHA was not accepted three times');
        }
    }
    printToStderr(`Xiaomi sent a code by ${channelLabel(option)}.`);
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            return await verification.verify(readLine('Code: '));
        } catch (error) {
            lastError = error;
            if (attempt === 2) throw error;
            printToStderr(error instanceof Error ? error.message : String(error));
        }
    }
    throw lastError instanceof Error ? lastError : new Error('unreachable');
}

/** The message for a CAPTCHA: the saved picture and its URL. */
export function captchaMessage(wanted: CaptchaRequired): string {
    const path = wanted.image.length > 0 ? saveCaptcha(wanted.image) : undefined;
    return `Xiaomi asks for a CAPTCHA. Image: ${path ?? 'not downloaded'} (URL ${wanted.url ?? '?'})`;
}

/** Step one without a terminal: log in from the keyring/environment and have a code sent. */
export async function loginSendCode(
    channel?: Channel,
    captcha?: string,
    httpFactory: HttpFactory = () => new Http(),
): Promise<Record<string, unknown>> {
    let verification: Verification;
    let options: { channel: Channel; target?: string }[] | undefined;
    let chosen = channel;
    if (captcha !== undefined && captcha !== '') {
        verification = loadPending(httpFactory);
        chosen = channel ?? verification.channel;
    } else {
        const given = await credentials(false);
        if (given === undefined) {
            throw new XiaomiError(
                'no Xiaomi credentials: run `phone-bench xiaomi login` once at a terminal, ' +
                    `or set ${ENV_USER} and ${ENV_PASSWORD}`,
            );
        }
        deletePending();
        try {
            const session = await passwordLogin(given[0], given[1], httpFactory);
            return {
                state: 'logged_in',
                session_file: saveSession(session),
                note: 'Xiaomi asked for no second step',
            };
        } catch (error) {
            if (!(error instanceof SecondStepRequired)) throw error;
            verification = error.verification;
        }
        options = await verification.options();
        chosen = choose(options, channel).channel;
    }
    if (chosen === undefined) throw new XiaomiError('no channel to send the code by');
    try {
        await verification.sendCode(chosen, captcha ?? '');
    } catch (error) {
        if (!(error instanceof CaptchaRequired)) throw error;
        verification.channel = chosen;
        savePending(verification);
        return {
            state: 'captcha',
            channel: chosen,
            captcha_image: error.image.length > 0 ? saveCaptcha(error.image) : null,
            captcha_url: error.url ?? null,
            next:
                'a person reads the image and runs `phone-bench xiaomi login --send-code --captcha TEXT` ' +
                'within ten minutes; phone-bench never guesses it',
        };
    }
    savePending(verification);
    return {
        state: 'code_sent',
        channel: chosen,
        target: options?.find((option) => option.channel === chosen)?.target,
        options,
        expires_in: 600,
        next: '`phone-bench xiaomi login --code CODE`',
    };
}

/** Step two: hand in the code, save the session (0600), drop the pending login. */
export async function loginVerify(
    code: string,
    httpFactory: HttpFactory = () => new Http(),
): Promise<Record<string, unknown>> {
    const verification = loadPending(httpFactory);
    const session = await verification.verify(code);
    const path = saveSession(session);
    deletePending();
    return { state: 'logged_in', session_file: path };
}

/** The zone: the given one, or the one of the account's region. */
export async function resolveZone(
    session: XiaomiSession,
    zone: string | undefined,
    httpFactory: HttpFactory = () => new Http(),
    region: typeof accountRegion = accountRegion,
): Promise<string> {
    if (zone !== undefined && zone !== '') return zone;
    const guessed = zoneForRegion(await region(session, httpFactory));
    if (guessed === undefined) {
        throw new XiaomiError(
            "the account's region is unknown; pass --zone (Singapore, China, India, Russia, Europe)",
        );
    }
    return guessed;
}

/** The description of an answer, in the best language the server sent. */
function answerDescription(answer: Record<string, unknown>): string {
    for (const key of ['descEN', 'description', 'desc', 'descCN']) {
        const value = answer[key];
        if (typeof value === 'string' && value !== '') return value;
    }
    return '';
}

/** What the server says about this phone, now or in an answer that was kept. */
interface ServerAnswer {
    readonly answer: Record<string, unknown>;
    /** Unknown for a kept answer. */
    readonly zone?: string;
    readonly clear: Record<string, unknown>;
    /** Whether the token of this answer is in the file. */
    readonly kept: boolean;
    readonly note?: string;
}

/**
 * Asks the unlock server, or takes the token it sent before.
 *
 * An answer with a token goes into its file first of all: there is one a month.
 */
async function askServer(
    context: DeviceContext,
    { serial, product }: { readonly serial: string; readonly product: string },
    options: Pick<UnlockOptions, 'zone' | 'allowPrompt' | 'saveSession' | 'newToken'>,
    withClear = false,
): Promise<ServerAnswer> {
    const path = context.unlockTokenPath();
    const deviceToken = readDeviceToken(context.fastboot, serial);
    const before = loadUnlockToken(serial, product, path);
    if (before?.deviceToken === deviceToken && options.newToken !== true) {
        return { answer: before.answer, clear: {}, kept: true };
    }
    const { session, service } = await context.obtainService(
        options.allowPrompt ?? false,
        options.saveSession ?? false,
        context.httpFactory,
    );
    const zone = await resolveZone(session, options.zone, context.httpFactory, context.region);
    const api = new context.unlockApi(zone, service, context.httpFactory);
    const clear = withClear ? await api.deviceClear(product) : {};
    const answer = await api.ahaUnlock(product, deviceToken);
    const carries = typeof answer.encryptData === 'string' && answer.encryptData !== '';
    if (!carries && interpret(answer).state !== 'ready') {
        const stale = before !== undefined && before.deviceToken !== deviceToken;
        return { answer, zone, clear, kept: false, ...(stale && { note: STALE_TOKEN }) };
    }
    let kept = false;
    try {
        saveUnlockToken({ serial, product, deviceToken, answer }, path);
        kept = true;
    } catch {
        // A full disk must not cost the token: it can still be used right now.
    }
    return { answer, zone, clear, kept };
}

const STALE_TOKEN =
    'A token from before is still saved, but the phone was restarted since, and it accepts a token only ' +
    'until then.';

const TRY_AGAIN =
    'The token is saved, but the phone accepts it only until it restarts. Leave it in fastboot and run `xiaomi unlock` again: ' +
    'that uses the saved token and does not ask the server. If the phone refuses it every time, ' +
    '`--new-token` asks the server for another one.';

/** The server's signed token, or an error that never contains it. */
function unlockBlob(answer: Record<string, unknown>): Uint8Array {
    const text = typeof answer.encryptData === 'string' ? answer.encryptData : '';
    const blob = parseHex(text);
    if (blob.length === 0) {
        throw new XiaomiError('the server said yes but sent no unlock token');
    }
    return blob;
}

function parseHex(text: string): Uint8Array {
    const clean = text.trim();
    if (clean.length === 0 || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) {
        return new Uint8Array(0);
    }
    const out = new Uint8Array(clean.length / 2);
    for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(clean.slice(2 * i, 2 * i + 2), 16);
    return out;
}

/**
 * Stages the token, unlocks, looks whether it worked and starts the phone.
 * Neither the record nor an error carries the token.
 */
async function unlocked(
    { fastboot, sleep, unlockTokenPath: path }: DeviceContext,
    { serial, product }: { readonly serial: string; readonly product: string },
    { answer, kept }: ServerAnswer,
): Promise<Record<string, unknown>> {
    try {
        stageAndUnlock(fastboot, serial, unlockBlob(answer));
    } catch (error) {
        if (!kept || !(error instanceof XiaomiError)) throw error;
        throw new XiaomiDeviceError(`${error.message}. ${TRY_AGAIN}`);
    }
    const done = { unlocked: true, erases_user_data: true };
    for (let tries = 0; tries < CONFIRM_TRIES; tries += 1) {
        // A missing phone would keep `getvar` waiting.
        const attached = fastbootSerials(fastboot).includes(serial);
        if (attached && truthy(getvar(fastboot, serial, 'unlocked')) === true) {
            dropUnlockToken(serial, product, path());
            const restarted = fastboot(['-s', serial, 'reboot'], 30_000).status === 0;
            return {
                ...done,
                confirmed: true,
                next: restarted
                    ? 'The phone says so itself. It starts now and erases its data; the first start takes longer.'
                    : 'The phone says so itself. Hold its power button to start it; it erases its data then.',
            };
        }
        await sleep(1000);
    }
    return {
        ...done,
        confirmed: false,
        // A Mi 10T Pro restarts by itself right after the unlock (seen 2026-12-25).
        next: fastbootSerials(fastboot).includes(serial)
            ? 'The phone accepted the unlock, but does not confirm it yet. Leave it in fastboot and ask it ' +
              'with `xiaomi status`.'
            : 'The phone accepted the unlock and restarted by itself; it erases its data now. Boot it with ' +
              'Power + Volume down later and run `xiaomi status` to see that it is unlocked.',
    };
}

/** How many seconds the phone gets to say that it is unlocked. */
const CONFIRM_TRIES = 20;

/** What a check takes. */
export interface UnlockCheckOptions {
    readonly serial?: string;
    readonly product?: string;
    readonly zone?: string;
    readonly allowPrompt?: boolean;
    readonly saveSession?: boolean;
    /** The caller accepts that a finished wait spends the month's token. */
    readonly acceptTokenBurn?: boolean;
    /** Asked with the serial and product when the wait is over; only the exact phrase unlocks. */
    readonly confirm?: (serial: string, product: string) => string;
}

/** The record of an unlock check. */
export interface UnlockCheckRecord extends UnlockResult {
    readonly serial: string;
    readonly product: string;
    /** Absent when the answer was one that was kept. */
    readonly zone?: string;
    readonly unlocked?: boolean;
    readonly erases_user_data?: boolean;
    readonly next?: string;
    readonly note?: string;
}

/**
 * Asks the server how many hours are left. Never stages on its own.
 *
 * When the wait is over the answer is this month's token, and it is kept.
 * With `confirm` the caller is asked for `ERASE <product>` and the token is
 * used at once; without it `unlock` can use it until the phone restarts.
 */
export async function unlockCheck(
    options: UnlockCheckOptions = {},
    context: Partial<DeviceContext> = {},
): Promise<UnlockCheckRecord> {
    if (options.acceptTokenBurn !== true) {
        throw new XiaomiDeviceError(
            "unlock-check needs accept_token_burn: if the waiting period is over, the server's answer is " +
                "this month's unlock token, which works only until the phone restarts",
        );
    }
    const seams = withContext(context);
    const { serial, product } = findDevice(
        seams.fastboot,
        options.serial,
        options.product ?? DEFAULT_PRODUCT,
    );
    if (truthy(getvar(seams.fastboot, serial, 'unlocked')) === true) {
        dropUnlockToken(serial, product, seams.unlockTokenPath());
        throw new XiaomiDeviceError('the bootloader is already unlocked');
    }
    const lease =
        options.confirm !== undefined
            ? seams.lease(LEASE_ID, `phone-bench xiaomi unlock-check ${product}`)
            : undefined;
    try {
        const found = await askServer(seams, { serial, product }, options);
        const { zone, answer, note } = found;
        const record: UnlockCheckRecord = {
            serial,
            product,
            ...(zone !== undefined && { zone }),
            ...interpret(answer),
            ...(note !== undefined && { note }),
        };
        if (record.state !== 'ready') return record;
        if (options.confirm?.(serial, product) === confirmationPhrase(product)) {
            return { ...record, ...(await unlocked(seams, { serial, product }, found)) } as UnlockCheckRecord;
        }
        return {
            ...record,
            unlocked: false,
            note: found.kept
                ? 'the waiting period is over and the token is saved. Run `xiaomi unlock` now, before the ' +
                  'phone restarts.'
                : 'the waiting period is over, but the token could not be saved. Run `xiaomi unlock` now, ' +
                  'before the phone restarts.',
        };
    } finally {
        lease?.release();
    }
}

/** What an unlock takes. */
export interface UnlockOptions {
    readonly serial?: string;
    readonly product?: string;
    readonly zone?: string;
    readonly confirm?: string;
    readonly allowPrompt?: boolean;
    readonly saveSession?: boolean;
    readonly dryRun?: boolean;
    /** Ask the server although a token for this start of the phone is saved. */
    readonly newToken?: boolean;
}

/**
 * Unlocks the bootloader. Erases all user data.
 *
 * `confirm` must be exactly `ERASE <product>`; there is no flag that
 * supplies it (the CLI asks a person at a terminal).
 */
export async function unlock(
    options: UnlockOptions = {},
    context: Partial<DeviceContext> = {},
): Promise<Record<string, unknown>> {
    const seams = withContext(context);
    const { serial, product } = findDevice(
        seams.fastboot,
        options.serial,
        options.product ?? DEFAULT_PRODUCT,
    );
    if (truthy(getvar(seams.fastboot, serial, 'unlocked')) === true) {
        dropUnlockToken(serial, product, seams.unlockTokenPath());
        throw new XiaomiDeviceError('the bootloader is already unlocked');
    }
    const plan = {
        serial,
        product,
        erases_user_data: true,
        steps: [
            'login',
            'device token',
            'server request',
            'fastboot stage',
            'fastboot oem unlock',
            'restart',
        ],
    };
    if (options.dryRun === true) return { dry_run: true, ...plan };
    if (options.confirm !== confirmationPhrase(product)) {
        throw new XiaomiDeviceError(
            'not confirmed: unlocking erases ALL data on the phone; ' +
                `the confirmation is the exact text '${confirmationPhrase(product)}'`,
        );
    }
    const lease = seams.lease(LEASE_ID, `phone-bench xiaomi unlock ${product}`);
    try {
        const found = await askServer(seams, { serial, product }, options, true);
        const { zone, clear, answer, note } = found;
        const result = interpret(answer);
        const base = { ...plan, ...(zone !== undefined ? { zone } : { saved_token: true }) };
        if (result.state !== 'ready') {
            return { ...base, unlocked: false, ...result, ...(note !== undefined && { note }) };
        }
        const done = await unlocked(seams, { serial, product }, found);
        return { ...base, ...done, server_notice: answerDescription(clear) || clear.notice };
    } finally {
        lease.release();
    }
}

/** Reads the phone (fastboot only). */
export function status(
    serial?: string,
    product?: string,
    fastboot: Fastboot = realFastboot,
    tokenPath: () => string = unlockTokenPath,
): XiaomiStatus {
    const found = phoneStatus(fastboot, serial, product);
    // Its work is done, and it must not lie around.
    if (found.unlocked === true) dropUnlockToken(found.serial, found.product, tokenPath());
    return found;
}

/** The serials fastboot sees, for a message. */
export function attached(serials: readonly string[]): string {
    return serials.length === 0 ? 'none' : serials.join(', ');
}

/** The service for the account's phone binding: `passportapi`. */
async function bindService(httpFactory: HttpFactory): Promise<PassportApi> {
    const session = loadSession();
    if (session === undefined) {
        throw new XiaomiError(
            'no saved Xiaomi session; log in first (`phone-bench xiaomi login --send-code`)',
        );
    }
    return new PassportApi(await openService(session, httpFactory, 'passportapi'), httpFactory);
}

/**
 * Step one of the bind: have Xiaomi text a code to `phone`. This sends an SMS.
 *
 * A CAPTCHA answer is handed to a person: the picture goes to a 0600 file,
 * and the number and the picture's `ick` cookie wait in a second 0600 file
 * for ten minutes.
 */
export async function bindPhoneSend(
    phone: string,
    captcha?: string,
    vtoken?: string,
    httpFactory: HttpFactory = () => new Http(),
): Promise<Record<string, unknown>> {
    const cleaned = phone.trim().replace(/ /g, '');
    phoneForServer(cleaned); // a malformed number fails before any request
    let pending: Record<string, unknown> | undefined;
    if (captcha !== undefined && captcha !== '') {
        pending = loadBindPending() as Record<string, unknown> | undefined;
        if (pending === undefined || pending.phone !== cleaned) {
            throw new XiaomiError(
                'no pending CAPTCHA for this number; run `xiaomi bind-phone --send-code --phone ...` first',
            );
        }
    }
    const api = await bindService(httpFactory);
    try {
        await api.sendPhoneTicket(cleaned, captcha ?? '', String((pending ?? {}).ick ?? ''), vtoken ?? '');
    } catch (error) {
        if (!(error instanceof PassportCaptcha)) throw error;
        let image: string | undefined;
        let ick: string | undefined;
        if (error.url !== undefined && onAccountHost(error.url)) {
            const fetch = httpFactory();
            try {
                // The same jar keeps the `ick` cookie the picture's answer is checked against.
                image = saveCaptcha(await fetch.fetch('GET', error.url, { limit: 1 << 20 }));
            } catch {
                image = undefined;
            }
            ick = fetch.cookies().ick;
        }
        saveBindPending({ phone: cleaned, ick: ick ?? '', type: error.kind });
        const picture = error.kind !== 'manMachine';
        return {
            state: 'captcha',
            code: error.code,
            description: error.description,
            captcha_type: error.kind,
            captcha_image: image ?? null,
            captcha_url: error.url ?? null,
            next: picture
                ? `the picture check (from /pass/getCode?icodeType=antispam) is enough: a person reads the ` +
                  `image and answers with \`xiaomi bind-phone --send-code --phone NUMBER --captcha TEXT\` ` +
                  'within ten minutes; the answer is case-sensitive'
                : `the picture check (from /pass/getCode?icodeType=antispam) is enough: a person reads the ` +
                  `image and answers with \`xiaomi bind-phone --send-code --phone NUMBER --captcha TEXT\`; ` +
                  "the answer is case-sensitive. Only as a fallback: --vtoken with the result of Xiaomi's " +
                  "slider check (it can only come from the app's captcha SDK)",
        };
    }
    saveBindPending({ phone: cleaned, ick: '', type: '' });
    return {
        state: 'code_sent',
        phone: maskPhone(cleaned),
        expires_in: 600,
        next:
            '`phone-bench xiaomi bind-phone --code CODE`. Xiaomi can answer "sent" without any SMS arriving ' +
            '(likely a rate limit); then wait and send again',
    };
}

/** Code 2: the account wants an identity check; send its code and park the state. */
async function identityStart(
    needed: PassportIdentity,
    session: XiaomiSession,
    pending: Record<string, unknown>,
    phone: string,
    ticket: string,
    channel: Channel | undefined,
    captcha: string,
    httpFactory: HttpFactory,
): Promise<Record<string, unknown>> {
    const verification = identityVerification(session, needed.url, httpFactory);
    const options = await verification.options();
    const option =
        channel !== undefined
            ? choose(options, channel)
            : (options.find((entry) => entry.channel === 'email') ??
              (options[0] as { channel: Channel; target?: string }));
    const record: Record<string, unknown> = {
        state: 'identity_code_sent',
        channel: option.channel,
        target: option.target ?? null,
        expires_in: 600,
    };
    try {
        await verification.sendCode(option.channel, captcha);
    } catch (error) {
        if (!(error instanceof CaptchaRequired)) throw error;
        verification.channel = option.channel;
        record.state = 'identity_captcha';
        record.captcha_url = error.url ?? null;
        record.captcha_image = error.image.length > 0 ? saveCaptcha(error.image) : null;
    }
    saveBindPending({
        ...pending,
        phone,
        ticket,
        identity: verification.toState() as Record<string, unknown>,
    });
    record.next =
        record.state === 'identity_captcha'
            ? 'a person reads the image and runs `xiaomi bind-phone --code SMS --captcha TEXT`'
            : '`xiaomi bind-phone --code SMS --email-code CODE` (SMS = the code from the first text)';
    return record;
}

/**
 * Step two of the bind: hand in the SMS code; the number is bound to the account.
 *
 * The account may first want an identity check (server code 2): that sends
 * a code to the recovery e-mail and answers `identity_code_sent`; a second
 * run with `emailCode` completes it, takes its `authST` and binds. The SMS
 * code is kept in the pending file meanwhile.
 */
export async function bindPhoneVerify(
    code: string | undefined,
    phone?: string,
    replace = false,
    emailCode?: string,
    captcha?: string,
    channel?: Channel,
    httpFactory: HttpFactory = () => new Http(),
): Promise<Record<string, unknown>> {
    let pending = (loadBindPending() ?? {}) as Record<string, unknown>;
    const cleaned = (phone ?? String(pending.phone ?? '')).trim().replace(/ /g, '');
    if (cleaned === '') throw new XiaomiError('no phone number: pass --phone, or send a code first');
    if (pending.phone !== cleaned) {
        // A new number: nothing else in the file belongs to it.
        pending = { phone: cleaned };
        saveBindPending(pending);
    }
    const ticket = code ?? (pending.ticket as string | undefined);
    if (ticket === undefined || ticket === '') throw new XiaomiError('no SMS code: pass --code');
    const session = loadSession();
    if (session === undefined) throw new XiaomiError('no saved Xiaomi session; log in first');
    const api = await bindService(httpFactory);
    const identity = pending.identity as Record<string, unknown> | undefined;
    let authSt = '';
    if (
        (emailCode !== undefined && emailCode !== '') ||
        (captcha !== undefined && captcha !== '' && identity !== undefined)
    ) {
        if (identity === undefined) {
            throw new XiaomiError('no identity check is pending; run `xiaomi bind-phone --code SMS` first');
        }
        const verification = Verification.fromState(identity, httpFactory);
        if (emailCode === undefined || emailCode === '') {
            // The CAPTCHA of the identity step, answered: send its code now.
            try {
                await verification.sendCode(verification.channel as Channel, captcha);
            } catch (error) {
                if (!(error instanceof CaptchaRequired)) throw error;
                throw new XiaomiError(`Xiaomi asks for the CAPTCHA again (${error.url ?? '?'})`);
            }
            saveBindPending({ ...pending, identity: verification.toState() as Record<string, unknown> });
            return {
                state: 'identity_code_sent',
                channel: verification.channel,
                target: null,
                expires_in: 600,
                next: '`xiaomi bind-phone --code SMS --email-code CODE`',
            };
        }
        authSt = await verification.identityToken(emailCode);
    }
    try {
        await api.bindPhone(cleaned, ticket, replace, authSt);
    } catch (error) {
        if (error instanceof PassportIdentity) {
            if (authSt !== '') {
                throw new XiaomiError('Xiaomi asks for an identity check again after it was done');
            }
            return identityStart(
                error,
                session,
                pending,
                cleaned,
                ticket,
                channel,
                captcha ?? '',
                httpFactory,
            );
        }
        if (error instanceof PassportError && error.code === CODE_WRONG_TICKET) {
            throw new XiaomiError(
                'Xiaomi refused the SMS code (70014): it is wrong or expired. The identity check before it ' +
                    'passed. Request a new SMS with `xiaomi bind-phone --send-code --phone ...`; an old code ' +
                    'worked about 30 minutes but not after about 45',
            );
        }
        throw error;
    }
    deleteBindPending();
    return { state: 'bound', phone: maskPhone(cleaned) };
}

/** Removes the pending login, the session and the keyring entry. */
export function logout(): Record<string, unknown> {
    deletePending();
    const removed = deleteSession();
    const cleared = keyringClear();
    return { removed, path: sessionPath(), keyring_cleared: cleared };
}

/** Stores the account and password in the keyring (a terminal). */
export function loginStore(user: string, password: string): Record<string, unknown> {
    keyringStore(user, password);
    return { stored: true, service: KEYRING_SERVICE };
}
