// What the unlock server's answers mean, and the small text helpers.
//
// WHY PURE. `interpret` decides whether a run may touch the phone, and
// that decision must be testable without an account or a device: it is a
// function of the server's answer object alone. The same goes for the
// phone-number normalisation, which decides what is sent to Xiaomi.

import { CODE_WAITING } from './wire.js';

/** The state of an unlock request, as the answer tells it. */
export type UnlockState = 'ready' | 'waiting' | 'refused';

/** What an unlock answer means, without the token in it. */
export interface UnlockResult {
    /** The server's result code. */
    readonly code: unknown;
    /** The server's own text, in the best language it sent. */
    readonly description: string;
    /** Whether the waiting period is over, still runs, or the request was refused. */
    readonly state: UnlockState;
    /** The hours of the waiting period that are left (`null` when unknown). */
    readonly hours: number | null;
    /** What the code means and what to do, for a refusal. */
    readonly hint?: string;
}

/** The server's description of an answer, in the best language it sent. */
export function description(answer: Record<string, unknown>): string {
    for (const key of ['descEN', 'description', 'desc', 'descCN']) {
        const value = answer[key];
        if (typeof value === 'string' && value !== '') return value;
    }
    return '';
}

/**
 * What a refusal code means.
 *
 * The codes and their causes are from MiUnlockTool's
 * `miunlock-codes-reference.md`; the hint is for the person reading the
 * output, not for the decision.
 */
export function hint(code: unknown): string {
    if (typeof code !== 'number') return '';
    switch (code) {
        case 20030:
            return 'this account already received an unlock token this month; wait for the 1st';
        case 20031:
            return 'the account is not bound: Developer options > Mi Unlock status > add account';
        case 20033:
            return 'Xiaomi does not let this account unlock; another account is needed';
        case 20035:
            return 'the server wants a newer client version (CLIENT_VERSION in the xiaomi wire module)';
        case 20045:
            return 'wrong unlock server for this account; pass --zone';
        default:
            return '';
    }
}

/**
 * Classifies an ahaUnlock answer without the token in it: ready, waiting or refused.
 *
 * The hours come from `data.waitHour` when the server sends it, and from
 * the description text ("unlock N hours later") when it does not.
 */
export function interpret(answer: Record<string, unknown>): UnlockResult {
    const code = answer.code;
    const text = description(answer);
    if (code === 0) {
        return { code, description: text, state: 'ready', hours: 0 };
    }
    if (code === CODE_WAITING) {
        const data = answer.data;
        let hours: number | null = null;
        if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
            const wait = (data as Record<string, unknown>).waitHour;
            if (typeof wait === 'number' && Number.isInteger(wait)) hours = wait;
        }
        if (hours === null) {
            const found = /(\d+)\s*hours?/i.exec(text);
            hours = found ? Number.parseInt(found[1] as string, 10) : null;
        }
        return { code, description: text, state: 'waiting', hours };
    }
    return { code, description: text, state: 'refused', hours: null, hint: hint(code) };
}

/** The text that has to be typed before the bootloader is unlocked. */
export function confirmationPhrase(product: string): string {
    return `ERASE ${product}`;
}

/** An international phone number: a plus, a country code without 0, up to 15 digits. */
export const PHONE_PATTERN = /^\+[1-9][0-9]{5,14}$/;

/**
 * A phone number as the account API wants it: E.164 with the plus, except
 * China (+86), which the app sends without the country code.
 */
export function phoneForServer(phone: string): string {
    const cleaned = phone.trim().replace(/ /g, '');
    if (!PHONE_PATTERN.test(cleaned)) {
        throw new Error('the phone number must be international, like +491701234567');
    }
    return cleaned.startsWith('+86') ? cleaned.slice(3) : cleaned;
}

/** A phone number for a report: the first three and the last three characters only. */
export function maskPhone(phone: string): string {
    return phone.length > 8 ? `${phone.slice(0, 3)}…${phone.slice(-3)}` : '…';
}

/** Whether a code looks like a Xiaomi SMS/e-mail code (4 to 12 letters or digits). */
export const CODE_PATTERN = /^[0-9A-Za-z]{4,12}$/;
