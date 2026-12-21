// Giving the restored login keyring the new login password.

import {
    BackupError,
    KEYRING_RESTORED,
    KEYRING_SCRIPT,
    USER_ENV,
    _,
    fmt,
    shellQuote,
} from '@phone-bench/core';

import { readPasswordFile } from './phone.js';
import type { Phone } from './phone.js';

/** The steps, for a dry run. */
export function planKeyring(device: string): string[] {
    return [
        fmt(_('lease {device}'), { device }),
        fmt(_('check that ~/{path} and the session bus are on the phone'), { path: KEYRING_RESTORED }),
        _(
            'ChangeWithMasterPassword on the restored keyring through the running daemon (old and new password on stdin only)',
        ),
        _('replace login.keyring with the rekeyed copy; the daemon is neither restarted nor unlocked'),
    ];
}

/** Rekeys the keyring; without `newPasswordFile` the new password is the sudo password. */
export function rekeyKeyring(
    phone: Phone,
    oldPasswordFile: string,
    newPasswordFile?: string,
): { output: string[] } {
    const passwords = [
        readPasswordFile(oldPasswordFile),
        newPasswordFile ? readPasswordFile(newPasswordFile) : phone.sudoPassword(),
    ];
    if (passwords.some((password) => password.length === 0 || password.includes(0x0a))) {
        throw new BackupError(_('each password file holds one non-empty line'));
    }
    const keyring = shellQuote(`${phone.home()}/${KEYRING_RESTORED}`);
    if (phone.try(`test -f ${keyring} && test -S /run/user/$(id -u)/bus`).status !== 0) {
        throw new BackupError(
            fmt(
                _(
                    "~/{path} or the user's session bus is missing: restore the home directory and log in on the phone first",
                ),
                { path: KEYRING_RESTORED },
            ),
        );
    }
    phone.say(_('keyring: rekeying through the running daemon'));
    const output = phone.ssh(
        `${USER_ENV} DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus python3 -c ${shellQuote(KEYRING_SCRIPT)}`,
        {
            what: _('rekeying the keyring'),
            stdin: Uint8Array.from(passwords.flatMap((password) => [...password, 0x0a])),
        },
    );
    return { output: output.trim().split('\n').filter(Boolean) };
}
