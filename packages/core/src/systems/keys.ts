// The public keys releases are checked with.
//
// A key is pinned here and never fetched during an install: a key from the
// same server as the image proves nothing.

import type { PinnedKey } from './types.js';

export interface PinnedKeyData {
    readonly kind: 'ssh' | 'pgp';
    /** The signer for `ssh-keygen -Y verify -I`, or the PGP fingerprint. */
    readonly identity: string;
    /** An `allowed_signers` line without the signer, or an armoured public key. */
    readonly key: string;
    /** Where the project publishes it, for a person who checks. */
    readonly source: string;
}

export const PINNED_KEYS: Readonly<Record<PinnedKey, PinnedKeyData>> = {};
