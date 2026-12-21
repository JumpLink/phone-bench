// The exit codes, so a shell script can tell a refused run from one that worked.

export const EXIT = {
    /** The run did what it was asked to do. */
    ok: 0,
    /** An expected failure, or a run that only read or planned. */
    readOnly: 1,
    /** Refused: a guard said no, a person has to act, or the command line was wrong. */
    refused: 2,
} as const;
