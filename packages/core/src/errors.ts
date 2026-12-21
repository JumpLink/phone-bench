// The failures a person is meant to read.
//
// A `BenchError` is an expected refusal: the CLI prints its message without
// a stack trace and ends with its exit code, the MCP server returns it as a
// tool error. Everything else is a bug and keeps its trace.

/** An expected failure, shown without a stack trace. */
export class BenchError extends Error {
    /** The exit code of the CLI. */
    readonly exitCode: number = 1;

    constructor(message: string) {
        super(message);
        this.name = new.target.name;
    }
}

/** The command or the tool was called wrongly. */
export class UsageError extends BenchError {
    override readonly exitCode: number = 2;
}

/** Another run holds the lease of the device. The code is `EX_TEMPFAIL`, as in scripts/phone-lease. */
export class LeaseBusy extends BenchError {
    override readonly exitCode: number = 75;
}
