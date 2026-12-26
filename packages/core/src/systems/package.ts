// A package for the recovery, run by the bench in an opened recovery (`porting/open-recovery.ts`).
//
// The recovery starts the program of a package with three words: the version of the protocol, the number of
// the file it writes its messages to, and the path of the package. Exit status 0 is success. Source: AOSP,
// `bootable/recovery/install/install.cpp`.

import { UsageError } from '../errors.js';
import { _, fmt } from '../i18n.js';
import type { PhoneModel } from './types.js';

export const UPDATER = 'META-INF/com/google/android/update-binary';
export const UPDATER_SCRIPT = 'META-INF/com/google/android/updater-script';

/** What a person agrees to. */
export interface PackagePlan {
    readonly model: PhoneModel;
    readonly port: string;
    /** The absolute path of the package. */
    readonly file: string;
    readonly sha256: string;
    /** Somebody gave the checksum, and it is right. Else nothing vouches for the file. */
    readonly checked: boolean;
    /** The recovery to open: its path and its content. */
    readonly recovery: string;
    readonly recoverySha256: string;
    /** The lines of its script that speak of erasing. */
    readonly erases: readonly string[];
    readonly backedUp: boolean;
    /** The phone stays in its recovery afterwards, for another file. */
    readonly stay: boolean;
}

/** It names the content of both files: a new one needs a new yes. */
export const packageConfirmation = ({
    model,
    port,
    sha256,
    checked,
    recoverySha256,
    stay,
}: PackagePlan): string =>
    `RUN ${sha256.slice(0, 10)}${checked ? '' : ' UNCHECKED'} IN ${recoverySha256.slice(0, 10)} ON ${model.codename} AT ${port}${stay ? ' AND STAY' : ''}`;

export function requirePackageConfirmation(plan: PackagePlan, given: string | undefined): void {
    if (given === packageConfirmation(plan)) return;
    throw new UsageError(
        fmt(_("the file can erase the phone, so it must be confirmed with '{phrase}'"), {
            phrase: packageConfirmation(plan),
        }),
    );
}

const ERASING =
    /(?<![a-z])(?:eras(?:e[sd]?|ing)|wip(?:e[sd]?|ing)|format(?:s|ted|ting)?|mkfs|mke2fs|make_f2fs|delete_recursive)(?![a-z])/i;
const MOST_LINES = 4;
const LONGEST_LINE = 160;

/** The lines of an install script that speak of erasing, for a person. A program in the package can hide more. */
export const eraseLines = (script: string): string[] =>
    script
        .split(/\r?\n/)
        .map((line) => line.replace(/\p{Cc}/gu, ' ').trim())
        .filter((line) => !line.startsWith('#') && ERASING.test(line))
        .slice(0, MOST_LINES)
        .map((line) => (line.length > LONGEST_LINE ? `${line.slice(0, LONGEST_LINE)}…` : line));

const END = 'phone-bench: the installer ended with';

/**
 * Runs the program of `file`, which lies in `directory`. Its messages go through a pipe: an installer in
 * shell opens `/proc/self/fd/1` again, and that fails with what adb gives it.
 */
export const updaterCommand = (directory: string, file: string): string =>
    `cd ${directory} && unzip -p ${file} ${UPDATER} > update-binary && chmod 755 update-binary && { ./update-binary 3 1 ${directory}/${file}; code=$?; echo; echo "${END} $code"; } | cat`;

export interface UpdaterAnswer {
    /** Undefined when the program did not come to its end. */
    readonly status?: number;
    /** What it showed on the screen, without the commands for the progress bar. */
    readonly lines: readonly string[];
}

const COMMANDS = /^(?:set_progress|progress|clear_display|enable_reboot|retry_update|log)\b/;

export function readUpdater(stdout: string): UpdaterAnswer {
    const rows = stdout.split(/[\r\n]+/).filter((row) => row.trim() !== '');
    // Only the last line counts: the installer can write the same words.
    const last = rows.at(-1) ?? '';
    const status = last.startsWith(END) ? Number.parseInt(last.slice(END.length), 10) : Number.NaN;
    const ended = !Number.isNaN(status);
    return {
        ...(ended && { status }),
        lines: (ended ? rows.slice(0, -1) : rows)
            .filter((row) => !COMMANDS.test(row))
            .map((row) =>
                row
                    .replace(/^ui_print ?/, '')
                    .replace(/\p{Cc}/gu, ' ')
                    .trimEnd(),
            )
            .filter((row) => row !== ''),
    };
}

/** What a record of an install has to say about its steps in the recovery. */
export const recoveryNote = (opened: boolean): string =>
    opened
        ? _(
              'The bench ran the package itself in the recovery it had opened. The recovery did not check the signature of the package; the bench had checked the file before.',
          )
        : _(
              'The steps in the recovery were left to a person. The recovery checks the signature of the package then.',
          );
