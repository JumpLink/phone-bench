// The answer of the unlock server that carries this month's token.
//
// WHY IT IS KEPT. The server hands out one token a month. Without this file a
// fault between the answer and `oem unlock` would cost a month. The whole
// answer is kept as it came, before anything reads it, so that even a fault in
// our reading of it can be repaired later.
//
// It is good for one phone only, and only while the bootloader names the same
// device token. A Mi 10T Pro names another one after each start (seen
// 2026-12-25). The file is 0600 and goes away once the phone is seen unlocked.

import { join } from 'node:path';

import { configDir, readPrivate, removeFile, writePrivate } from '../private-files.js';

export interface UnlockToken {
    readonly serial: string;
    readonly product: string;
    /** What the bootloader called itself when the server signed the answer. */
    readonly deviceToken: string;
    readonly answer: Record<string, unknown>;
}

/** `~/.config/phone-bench/xiaomi-unlock-token.json`. */
export const unlockTokenPath = (): string => join(configDir(), 'xiaomi-unlock-token.json');

export function saveUnlockToken(token: UnlockToken, path: string): void {
    writePrivate(path, JSON.stringify({ ...token, created: new Date().toISOString() }));
}

/** The kept answer for this phone; `undefined` when there is none or the file is damaged. */
export function loadUnlockToken(serial: string, product: string, path: string): UnlockToken | undefined {
    const text = readPrivate(path);
    if (text === undefined) return undefined;
    let token: UnlockToken;
    try {
        token = JSON.parse(text) as UnlockToken;
    } catch {
        return undefined;
    }
    const fits = token?.serial === serial && token.product === product;
    return fits && typeof token.answer === 'object' && token.answer !== null ? token : undefined;
}

/** Forgets the token of this phone; that of another one stays. */
export function dropUnlockToken(serial: string, product: string, path: string): void {
    if (loadUnlockToken(serial, product, path) !== undefined) removeFile(path);
}
