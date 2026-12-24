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

export const PINNED_KEYS: Readonly<Record<PinnedKey, PinnedKeyData>> = {
    // The fingerprint also stands on https://packages.denialwm.org/. The signing subkey ends on 2027-07-25.
    denial: {
        kind: 'pgp',
        identity: 'AE4108FA5E91E26BE0EE331E0F5B3AD16E023091',
        source: 'https://github.com/denialwm/denial/blob/main/packaging/arch/denial-repo-key.asc',
        key: `-----BEGIN PGP PUBLIC KEY BLOCK-----

mDMEamT4UxYJKwYBBAHaRw8BAQdAHCgDMjTKWvlTgtI0C0YWWcEqbXzmlEFi0+fk
vzsxg1a0QURvY3RvciBMb2dpeCAoRGVuaWFsIFJlcG9zaXRvcnkgU2lnbmluZykg
PGRvY3Rvci5sb2dpeEBnbWFpbC5jb20+iJYEExYKAD4WIQSuQQj6XpHia+DuMx4P
WzrRbgIwkQUCamT4UwIbAQUJCWYBgAULCQgHAgYVCgkICwIEFgIDAQIeAQIXgAAK
CRAPWzrRbgIwkREzAQD/cXGPfwLvWsixzYDHJsCBEV0FcZ5vuR4dSXFcYzpRNQD9
FqZGLCAKKsI6uFMG7WTschlsFO+LMsN2RIAFl2TTZwC4MwRqZPhTFgkrBgEEAdpH
DwEBB0CFzTLBDzyZXdBfJSTKwiHBuU0erN5h+BJiiyTEWAWkaIj1BBgWCgAmFiEE
rkEI+l6R4mvg7jMeD1s60W4CMJEFAmpk+FMCGwIFCQHhM4AAgQkQD1s60W4CMJF2
IAQZFgoAHRYhBAsFZbAkDYPGu+VYI2viHKrN0My3BQJqZPhTAAoJEGviHKrN0My3
Ct0BAPHSeHV1ONmzO3nJTzVw9f0o7XHNmp7ZUeTEbegwRcngAQDIICiDV+MLXwJo
HEVYwuw079te7rwAzEPYzASDflXKCyUQAP9tTrtAGhND/jl4YOjNx2wGzIj2J9C4
PO4RsuVQrxy+hwD8Duuz1jmsxl9P3UiX4RoleJHcjQi+2iszd/Sog1pslwU=
=gCe+
-----END PGP PUBLIC KEY BLOCK-----
`,
    },
};
