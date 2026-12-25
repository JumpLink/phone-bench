// The partitions whose content exists only once, in this one phone.
//
// No image of the maker brings them back: the numbers and the calibration of the
// radio (IMEI, EFS), the calibration of the sensors, and what the factory wrote
// about this one device. The names differ by chip and maker, so the list is long
// and a phone has only some of them. The bench reads them and never writes them.

import { _ } from '../i18n.js';

/** What a partition is saved for. */
export type UniqueKind = 'radio' | 'calibration' | 'identity';

const UNIQUE: readonly (readonly [UniqueKind, RegExp])[] = [
    // Qualcomm. A phone with a modem chip of its own keeps the data in `mdm…efs…`, and its
    // `modemst1` is empty: seen on a Mi 10T Pro.
    ['radio', /^(modemst[12]|fsg|fsc|mdm\w*efs\w?)$/],
    // Samsung and Google Tensor.
    ['radio', /^(efs|sec_efs|cpefs|efs_backup|modem_userdata)$/],
    // MediaTek.
    ['radio', /^(nvram|nvdata|nvcfg|protect[12]|protect_[fs])$/],
    // Unisoc.
    ['radio', /^(prodnv|\w*fixnv\d|\w*runtimenv\d)$/],
    // Huawei.
    ['radio', /^(modemnvm_\w+|nvme)$/],
    // OnePlus and Oppo.
    ['radio', /^((oem|oppo)_?(dycnvbk|stanvbk))$/],
    ['calibration', /^(persist|persist_?(bak|backup)|sns)$/],
    // What a Qualcomm chip measured about its own memory; `mdmddr` is that of a modem chip of its own.
    ['calibration', /^(ddr|mdm\w*ddr)$/],
    [
        'identity',
        /^(devinfo|secdata|proinfo|miscdata|oeminfo|oem_misc1|ocdt|cdt|param|utags|utagsbackup|hw|cid|ta|ltalabel)$/,
    ],
];

/** What this partition is saved for, or undefined for one that an image can bring back. */
export function uniqueKind(partition: string): UniqueKind | undefined {
    const name = partition.toLowerCase();
    return UNIQUE.find(([, pattern]) => pattern.test(name))?.[0];
}

/** One partition of a backup. */
export interface BackupPart {
    readonly partition: string;
    readonly kind: UniqueKind;
    readonly bytes: number;
    readonly sha256: string;
    /** Only zeros: nothing to save, and there is no file. */
    readonly empty: boolean;
    /** The phone wrote to it while it was read, as a running modem does. */
    readonly changing: boolean;
}

/** The description of a backup. It names one phone, so it stays on this computer. */
export interface PhoneBackup {
    readonly codename: string;
    readonly serial: string;
    readonly createdAt: string;
    readonly parts: readonly BackupPart[];
    /** Partitions that could not be read, with the reason. */
    readonly failed: readonly { readonly partition: string; readonly error: string }[];
}

/** Whether something of this kind is really in the backup. */
export const holds = ({ parts }: Pick<PhoneBackup, 'parts'>, kind: UniqueKind): boolean =>
    parts.some((part) => part.kind === kind && !part.empty);

/** What a person has to know about a backup that lacks something. */
export function backupGaps(backup: Pick<PhoneBackup, 'parts' | 'failed'>): string[] {
    return [
        ...(holds(backup, 'radio')
            ? []
            : [
                  _(
                      'No radio data was found, so the IMEI is not in this backup. This phone keeps it somewhere the bench does not know.',
                  ),
              ]),
        ...(holds(backup, 'calibration')
            ? []
            : [_('No calibration data was found; this phone keeps it somewhere the bench does not know.')]),
    ];
}
