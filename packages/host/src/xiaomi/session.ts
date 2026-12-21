// The private files of the Xiaomi login.
//
// WHY THE MODES ARE CHECKED AND NOT JUST SET. The session file holds a
// `passToken`, which opens the account's unlock session without the
// password; the pending files hold half-finished logins. A file that
// others can read is refused, not silently re-chmodded: someone may have
// copied it, and the answer has to say so.

import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import { BenchError, XiaomiError } from '@phone-bench/core';

import { configDir, readPrivate, removeFile, writePrivate } from '../private-files.js';

/** How long a half-finished login or bind waits for its code, in seconds. */
export const PENDING_TTL = 600;

/** The fields a saved session has. */
export interface StoredSession {
    readonly userId: string;
    readonly passToken: string;
    readonly deviceId: string;
}

/** Where the saved session lives. */
export function sessionPath(): string {
    return join(configDir(), 'xiaomi-session.json');
}

/** Where a half-finished login waits between two calls. */
export function pendingPath(): string {
    return join(configDir(), 'xiaomi-pending.json');
}

/** Where the CAPTCHA picture is saved for a person to read. */
export function captchaPath(): string {
    return join(configDir(), 'xiaomi-captcha.img');
}

/** Where the half-finished phone binding waits. */
export function bindPendingPath(): string {
    return join(configDir(), 'xiaomi-bind-phone.json');
}

/** Writes the session (only the three fields that matter), 0600. */
export function saveSession(session: StoredSession, path: string = sessionPath()): string {
    return writePrivate(
        path,
        JSON.stringify({ userId: session.userId, passToken: session.passToken, deviceId: session.deviceId }),
    );
}

/** Reads the session, or `undefined` when there is none. */
export function loadSession(path: string = sessionPath()): StoredSession | undefined {
    const text = readPrivate(path);
    if (text === undefined) return undefined;
    let data: unknown;
    try {
        data = JSON.parse(text);
    } catch {
        throw new XiaomiError(`${path} is not valid JSON`);
    }
    if (data === null || typeof data !== 'object') {
        throw new XiaomiError(`${path} lacks userId, passToken or deviceId`);
    }
    const record = data as Record<string, unknown>;
    const fields = ['userId', 'passToken', 'deviceId'] as const;
    if (!fields.every((field) => typeof record[field] === 'string' && record[field] !== '')) {
        throw new XiaomiError(`${path} lacks userId, passToken or deviceId`);
    }
    return {
        userId: record.userId as string,
        passToken: record.passToken as string,
        deviceId: record.deviceId as string,
    };
}

/** Deletes the session; whether there was one. */
export function deleteSession(path: string = sessionPath()): boolean {
    if (!existsSync(path)) return false;
    unlinkSync(path);
    return true;
}

/** Saves a CAPTCHA picture, 0600. */
export function saveCaptcha(image: Uint8Array, path: string = captchaPath()): string {
    return writePrivate(path, image);
}

/** The state of a phone binding that waits between two calls. */
export interface BindPending {
    readonly phone?: string;
    readonly ick?: string;
    readonly type?: string;
    readonly ticket?: string;
    readonly identity?: Record<string, unknown>;
    readonly created?: number;
}

/** Saves the half-finished phone binding, 0600. */
export function saveBindPending(state: BindPending, path: string = bindPendingPath()): string {
    return writePrivate(path, JSON.stringify({ ...state, created: Date.now() / 1000 }));
}

/**
 * Loads the half-finished phone binding.
 *
 * An expired file keeps only the phone number: the codes, the identity
 * check and the CAPTCHA cookie are stale, but the number is still what the
 * next call would send. Only a successful bind deletes the file.
 */
export function loadBindPending(
    path: string = bindPendingPath(),
    now: () => number = () => Date.now() / 1000,
): BindPending | undefined {
    let text: string | undefined;
    try {
        text = readPrivate(path);
    } catch (error) {
        if (error instanceof BenchError) throw error;
        return undefined;
    }
    if (text === undefined) return undefined;
    let state: unknown;
    try {
        state = JSON.parse(text);
    } catch {
        state = undefined;
    }
    if (state === null || typeof state !== 'object' || typeof (state as BindPending).created !== 'number') {
        deleteBindPending(path);
        return undefined;
    }
    const record = state as BindPending;
    if (now() - (record.created as number) > PENDING_TTL) {
        const phone = record.phone;
        deleteBindPending(path);
        if (phone === undefined || phone === '') return undefined;
        saveBindPending({ phone }, path);
        return { phone, created: now() };
    }
    return record;
}

/** Deletes the pending binding and its CAPTCHA picture. */
export function deleteBindPending(path: string = bindPendingPath()): void {
    removeFile(path);
    if (path === bindPendingPath()) removeFile(captchaPath());
}
