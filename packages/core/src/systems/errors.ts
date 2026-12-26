import { BenchError, UsageError } from '../errors.js';
import { _, fmt } from '../i18n.js';

/** An install the bench refuses or could not finish. */
export class InstallError extends BenchError {}

export const noPartition = (name: string): InstallError =>
    new InstallError(fmt(_('the phone has no partition with the name "{name}"'), { name }));

/** Refuses a change nobody confirmed word for word. */
export function requireExactly(confirmation: string, given: string | undefined): void {
    if (given === confirmation) return;
    throw new UsageError(
        fmt(_('this changes the phone; confirm it with exactly: {confirmation}'), { confirmation }),
    );
}

/** How the phone is after a change of the partition `shared` that failed. */
export type PartitionChangeState =
    /** Nothing but a check of the file system happened. */
    | 'untouched'
    /** The table is the old one; the file system of Linux may be smaller already. */
    | 'smaller'
    /** Neither the old nor the new table is known to be whole. The phone must not restart. */
    | 'broken'
    /** The new table is there, `shared` is not ready. */
    | 'not-ready'
    /** The table is right, but Linux does not fill its partition yet. */
    | 'not-grown';

/** Its message is for the command line. An app says what to do in its own words, from `state`. */
export class PartitionChangeFailed extends InstallError {
    /** What went wrong, without what to do now. */
    readonly reason: string;
    readonly state: PartitionChangeState;
    /** Where the old and the new table are saved on this computer. */
    readonly saved: string | undefined;

    constructor(reason: string, hint: string, state: PartitionChangeState, saved?: string) {
        super(`${reason}\n${hint}`);
        this.reason = reason;
        this.state = state;
        this.saved = saved;
    }
}
