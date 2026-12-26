// The update of an Android that starts from the partition `recovery`, beside a Linux in `boot`.
//
// Such a phone has no recovery left, so Android cannot install its updates. The zip writes `boot`, `dtbo` and
// `recovery` as on any phone; afterwards the Linux goes back into `boot`, and the new Android into `recovery`.

import { UsageError } from '../errors.js';
import { _, fmt } from '../i18n.js';
import { openBootImage } from '../porting/boot-image.js';
import type { ImageSource } from '../porting/files/image.js';
import { isRecoveryImage } from '../porting/open-recovery.js';
import type { Packing } from '../porting/open-recovery.js';
import { InstallError } from './errors.js';
import type { PhoneModel } from './types.js';

/** What a person agrees to. */
export interface AndroidUpdatePlan {
    readonly model: PhoneModel;
    readonly port: string;
    /** The zip of the new Android. */
    readonly file: string;
    readonly sha256: string;
    /** Somebody gave the checksum, and it is right. */
    readonly checked: boolean;
    /** The partitions its script writes. */
    readonly writes: readonly string[];
    /** Of its `boot.img` and its `dtbo.img`, one behind the other. */
    readonly imagesSha256: string;
    /** The Linux to put into `boot`, from a run that broke off. Without it the one on the phone is saved and kept. */
    readonly boot?: { readonly file: string; readonly sha256: string };
    readonly recovery: string;
    readonly recoverySha256: string;
    readonly recoveryGiven: boolean;
    readonly backedUp: boolean;
}

/** Like `packageConfirmation`: it names all that runs and all that is written. */
export const androidUpdateConfirmation = (plan: AndroidUpdatePlan): string =>
    [
        `UPDATE ANDROID WITH ${plan.sha256}${plan.checked ? '' : ' UNCHECKED'} IMAGES ${plan.imagesSha256}`,
        ...(plan.boot === undefined ? [] : [`BOOT ${plan.boot.sha256}`]),
        `IN ${plan.recoverySha256} ON ${plan.model.codename} AT ${plan.port}`,
    ].join(' ');

export function requireAndroidUpdateConfirmation(plan: AndroidUpdatePlan, given: string | undefined): void {
    const confirmation = androidUpdateConfirmation(plan);
    if (given === confirmation) return;
    throw new UsageError(
        fmt(_('this changes the phone; confirm it with exactly: {confirmation}'), { confirmation }),
    );
}

type Unpack = Pick<Packing, 'gunzip'>;

/** What starts from an image: a recovery, an Android, or another system such as a Linux. */
export function systemOf(image: ImageSource, packing: Unpack): 'recovery' | 'android' | 'other' {
    // The bootloader hands these words on; only Android's `init` reads them, and only its images ask for them.
    if (!/(?:^|\s)androidboot\./.test(openBootImage(image).commandLine)) return 'other';
    return isRecoveryImage(image, packing) ? 'recovery' : 'android';
}

/** Refuses an image that is no Linux to keep in `boot`. */
export function requireLinuxBoot(boot: ImageSource, packing: Unpack): void {
    if (systemOf(boot, packing) === 'other') return;
    throw new InstallError(
        _(
            'an Android starts from the boot partition, not a Linux beside it. If an update broke off here, give the saved boot image of the Linux with --boot.',
        ),
    );
}

/** Refuses a phone whose `recovery` holds something else than an Android. */
export function requireSecondAndroid(recovery: ImageSource, packing: Unpack): void {
    switch (systemOf(recovery, packing)) {
        case 'android':
            return;
        case 'recovery':
            throw new InstallError(
                _(
                    'the recovery partition holds a recovery and no Android. If this phone has two systems, an update broke off here: give the saved boot image of the Linux with --boot.',
                ),
            );
        case 'other':
            throw new InstallError(_('no Android starts from the recovery partition of this phone'));
    }
}

/** The version of Android in the header and its patch level, as one number that only grows. */
const versionAt = (image: ImageSource): number =>
    new DataView(image.read(44, 4).slice().buffer).getUint32(0, true);

/** Refuses an older Android: it would not start with the data of a newer one. */
export function requireNoOlder(next: ImageSource, now: ImageSource): void {
    if (versionAt(next) >= versionAt(now)) return;
    throw new InstallError(
        _('the zip has an older Android than the phone; it would not start with the data of the newer one'),
    );
}
