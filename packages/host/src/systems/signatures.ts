// Checks signatures against the keys pinned in core, with ssh-keygen and gpgv.
//
// THE KEYRING IS A TEMPORARY FILE with the one pinned key in it. The person's
// own keyring is never read: a key somebody imported once proves nothing here.

import GLib from 'gi://GLib';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { InstallError, _, fmt } from '@phone-bench/core';
import type { PinnedKeyData, Signature } from '@phone-bench/core';

import type { ProgramResult } from '../program.js';
import type { SystemsContext } from './seams.js';

/** A large image is read from disk once. */
const VERIFY_MS = 30 * 60_000;

/** The bytes inside ASCII armour: gpgv reads only binary keyrings. */
function dearmor(armoured: string): Uint8Array {
    const blocks = [
        ...armoured.matchAll(
            /-----BEGIN PGP PUBLIC KEY BLOCK-----\r?\n([\s\S]*?)-----END PGP PUBLIC KEY BLOCK-----/g,
        ),
    ];
    if (blocks.length === 0) throw new InstallError(_('the pinned key is not an armoured PGP key'));
    const parts = blocks.map(([, block]) => {
        const rows = (block as string).split(/\r?\n/);
        // Headers such as `Comment:` end with an empty line; the last row is a checksum.
        const start = rows.indexOf('') + 1;
        const body = rows.slice(start).filter((row) => row !== '' && !row.startsWith('='));
        return GLib.base64_decode(body.join(''));
    });
    const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const part of parts) {
        bytes.set(part, offset);
        offset += part.length;
    }
    return bytes;
}

function pinned(context: SystemsContext, name: string, kind: PinnedKeyData['kind']): PinnedKeyData {
    const key = Object.hasOwn(context.keys, name) ? context.keys[name] : undefined;
    if (key === undefined || key.kind !== kind) {
        throw new InstallError(fmt(_('the bench has no pinned key {key}'), { key: name }));
    }
    return key;
}

async function inPrivateDirectory<T>(work: (directory: string) => Promise<T>): Promise<T> {
    const directory = mkdtempSync(join(tmpdir(), 'phone-bench-keys-'));
    try {
        return await work(directory);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

const fingerprint = (text: string): string => text.replace(/\s/g, '').toUpperCase();

/**
 * Whether gpgv saw a good signature of the pinned key. The exit status does not
 * say so: it is also bad when the document has a second signature by a key
 * that is not in the keyring.
 */
function signedBy(result: ProgramResult, key: PinnedKeyData): boolean {
    const status = result.stdout
        .split('\n')
        .filter((line) => line.startsWith('[GNUPG:] '))
        .map((line) => line.split(' ').slice(1));
    const has = (word: string): boolean => status.some(([first]) => first === word);
    if (has('NODATA') || has('UNEXPECTED') || status.filter(([first]) => first === 'PLAINTEXT').length > 1) {
        return false;
    }
    if (has('BADSIG') || has('EXPKEYSIG') || has('REVKEYSIG') || has('EXPSIG') || !has('GOODSIG'))
        return false;
    const wanted = fingerprint(key.identity);
    // The key that signed is the second word, its primary key the last one.
    return status.some((words) => words[0] === 'VALIDSIG' && [words[1], words.at(-1)].includes(wanted));
}

async function gpgv(
    context: SystemsContext,
    directory: string,
    key: PinnedKeyData,
    args: readonly string[],
): Promise<boolean> {
    const keyring = join(directory, 'key.gpg');
    writeFileSync(keyring, dearmor(key.key), { mode: 0o600 });
    const result = await context.run(
        ['gpgv', '--homedir', directory, '--keyring', keyring, '--status-fd', '1', ...args],
        { timeoutMs: VERIFY_MS },
    );
    if (result.status === -1) {
        throw new InstallError(fmt(_('gpgv did not run: {error}'), { error: result.stderr.trim() }));
    }
    return signedBy(result, key);
}

/**
 * The one signed block of a document. gpgv would write the text of every block
 * into its output, but a good signature vouches only for its own.
 */
function signedBlock(document: string): string | undefined {
    const starts = document.match(/^-----BEGIN PGP SIGNED MESSAGE-----/gm)?.length;
    const blocks = document.match(
        /^-----BEGIN PGP SIGNED MESSAGE-----\r?\n[\s\S]*?^-----END PGP SIGNATURE-----\r?$/gm,
    );
    return starts === 1 && blocks?.length === 1 ? blocks[0] : undefined;
}

/** The text inside a clear-signed document. What stands around the signed part is dropped. */
export async function clearsignedText(
    context: SystemsContext,
    document: string,
    keyName: string,
): Promise<string> {
    const key = pinned(context, keyName, 'pgp');
    const block = signedBlock(document);
    if (block === undefined) {
        throw new InstallError(_('the document is not one clear-signed text'));
    }
    return inPrivateDirectory(async (directory) => {
        const signed = join(directory, 'signed');
        const text = join(directory, 'text');
        writeFileSync(signed, `${block}\n`, { mode: 0o600 });
        if (!(await gpgv(context, directory, key, ['--output', text, signed]))) {
            throw new InstallError(
                fmt(_('the signature does not fit the pinned key {key}'), { key: keyName }),
            );
        }
        return readFileSync(text, 'utf8');
    });
}

/** Checks a detached signature over a file, or throws. */
export async function requireSignature(
    context: SystemsContext,
    signature: Signature,
    signatureBytes: Uint8Array,
    path: string,
    file: string,
): Promise<void> {
    const good = await inPrivateDirectory(async (directory) => {
        const signaturePath = join(directory, 'signature');
        writeFileSync(signaturePath, signatureBytes, { mode: 0o600 });
        const key = pinned(context, signature.key, signature.kind);
        if (signature.kind === 'pgp') return gpgv(context, directory, key, [signaturePath, path]);
        const signers = join(directory, 'allowed_signers');
        writeFileSync(signers, `${key.identity} ${key.key.trim()}\n`, { mode: 0o600 });
        const result = await context.run(
            [
                'ssh-keygen',
                '-Y',
                'verify',
                '-f',
                signers,
                '-I',
                key.identity,
                '-n',
                signature.namespace,
                '-s',
                signaturePath,
            ],
            { stdinPath: path, timeoutMs: VERIFY_MS },
        );
        if (result.status === -1) {
            throw new InstallError(
                fmt(_('ssh-keygen did not run: {error}'), { error: result.stderr.trim() }),
            );
        }
        return result.ok;
    });
    if (!good) {
        throw new InstallError(
            fmt(_('the signature of {file} does not fit the pinned key {key}; the file is not used'), {
                file,
                key: signature.key,
            }),
        );
    }
}
