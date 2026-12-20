// The private files of the Xiaomi login.
//
// WHY THE MODES ARE CHECKED AND NOT JUST SET. The session file holds a
// `passToken`, which opens the account's unlock session without the
// password; the pending files hold half-finished logins. A file that
// others can read is refused, not silently re-chmodded: someone may have
// copied it, and the answer has to say so.
//
// Every write goes to a 0600 staging file that is renamed into place, so a
// crash never leaves a half-written session that parses as a shorter one.

import { chmodSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import GLib from 'gi://GLib';

import { XiaomiError } from '@phone-bench/core';

/** How long a half-finished login or bind waits for its code, in seconds. */
export const PENDING_TTL = 600;

/** The fields a saved session has. */
export interface StoredSession {
    readonly userId: string;
    readonly passToken: string;
    readonly deviceId: string;
}

/** The configuration directory of the bench. */
function configDir(): string {
    const base = GLib.getenv('XDG_CONFIG_HOME');
    return join(base !== null && base !== '' ? base : join(homedir(), '.config'), 'phone-bench');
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

/**
 * Writes a private file: 0600, in a directory created as 0700, atomically.
 *
 * An existing directory keeps its mode (it may be the user's own), but the
 * file is always 0600 and always moved into place.
 */
export function writePrivate(path: string, data: Uint8Array | string): string {
    const directory = dirname(path);
    if (!existsSync(directory)) mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temp = `${path}.tmp`;
    const fd = openSync(temp, 'w', 0o600);
    try {
        writeSync(fd, typeof data === 'string' ? new TextEncoder().encode(data) : data);
    } finally {
        closeSync(fd);
    }
    chmodSync(temp, 0o600);
    renameSync(temp, path);
    return path;
}

/** Reads a private file; a file readable by others is an error. */
export function readPrivate(path: string): string | undefined {
    try {
        if ((statSync(path).mode & 0o077) !== 0) {
            throw new XiaomiError(`${path} is readable by others; chmod 600 it or delete it`);
        }
        return readFileSync(path, 'utf-8');
    } catch (error) {
        if ((error as { code?: string }).code === 'ENOENT') return undefined;
        throw error;
    }
}

/** Deletes a file, ignoring a missing one. */
export function removeFile(path: string): void {
    try {
        unlinkSync(path);
    } catch (error) {
        if ((error as { code?: string }).code !== 'ENOENT') throw error;
    }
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
    return { userId: record.userId as string, passToken: record.passToken as string, deviceId: record.deviceId as string };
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
        if (error instanceof XiaomiError) throw error;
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
