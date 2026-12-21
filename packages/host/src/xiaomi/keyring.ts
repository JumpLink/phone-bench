// The login keyring, through libsecret's `secret-tool`.
//
// WHY THE CLI AND NOT A LIBSECRET BINDING. The bench already shells out for
// git and the assembler, and `secret-tool` is the one interface that works
// the same in a session with a keyring and in one without. Two items sit
// under one service attribute, so the account name can be looked up
// without knowing it first.
//
// THE SECRET GOES ON STDIN. `secret-tool store` reads it from stdin, and
// that is the only way it is passed: an argument would be in the process
// list for as long as the call runs, and in the shell history of a person
// who ran it by hand.

import { XiaomiError } from '@phone-bench/core';

import { programPath, runProgram } from '../program.js';
import type { ProgramResult } from '../program.js';

/** The libsecret service attribute both items share. */
export const KEYRING_SERVICE = 'phone-bench-xiaomi';

/** How `secret-tool` is run; a test passes a fake keyring. */
export type SecretTool = (args: readonly string[], secret?: string) => ProgramResult | undefined;

/** Runs the real `secret-tool`, or returns `undefined` when it is missing. */
export const realSecretTool: SecretTool = (args, secret) => {
    if (programPath('secret-tool') === undefined) return undefined;
    return runProgram(['secret-tool', ...args], { stdin: secret, timeoutMs: 30_000 });
};

/** The stored account and password, or `undefined` when the keyring has none. */
export function keyringCredentials(secretTool: SecretTool = realSecretTool): [string, string] | undefined {
    const found: string[] = [];
    for (const kind of ['user', 'password']) {
        const result = secretTool(['lookup', 'service', KEYRING_SERVICE, 'kind', kind]);
        if (result === undefined || result.status !== 0 || result.stdout === '') return undefined;
        found.push(result.stdout.replace(/\n$/, ''));
    }
    const [user, password] = found;
    return found.every((value) => value !== '') ? [user as string, password as string] : undefined;
}

/** Stores the account and the password in the keyring. */
export function keyringStore(user: string, password: string, secretTool: SecretTool = realSecretTool): void {
    for (const [kind, secret] of [
        ['user', user],
        ['password', password],
    ] as const) {
        const result = secretTool(
            ['store', `--label=phone-bench Xiaomi ${kind}`, 'service', KEYRING_SERVICE, 'kind', kind],
            secret,
        );
        if (result === undefined) {
            throw new XiaomiError('secret-tool is not installed (libsecret)');
        }
        if (result.status !== 0) {
            // stderr only: secret-tool never echoes the secret it read on stdin.
            throw new XiaomiError(
                `secret-tool could not store the Xiaomi ${kind}: ${result.stderr.trim().slice(-200)}`,
            );
        }
    }
}

/** Removes the keyring items; whether there was one to remove. */
export function keyringClear(secretTool: SecretTool = realSecretTool): boolean {
    const had = keyringCredentials(secretTool) !== undefined;
    const result = secretTool(['clear', 'service', KEYRING_SERVICE]);
    return had && result !== undefined && result.status === 0;
}
