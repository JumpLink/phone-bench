// What the links to a running Switch raise.

import { BenchError } from '../errors.js';

/** Sphaira's USB exchange failed. */
export class SphairaError extends BenchError {}

/** Nothing crossed the USB link in time; no byte was lost, so the call may be repeated. */
export class SphairaTimeout extends SphairaError {}

/** hekate's USB bench channel failed or refused. */
export class BenchControlError extends BenchError {}

/** A network channel of the console failed: sys-botbase, or the bench channel below. */
export class SwitchRemoteError extends BenchError {}

/** Sphaira's bench channel failed: refused, timed out, malformed line, authentication. */
export class BenchChannelError extends SwitchRemoteError {}

/** The console answered ERR. */
export class BenchReplyError extends BenchChannelError {
    /** The console's own word for it, e.g. `busy`. */
    readonly error: string;
    /** The libnx result code, when one is involved. */
    readonly result: unknown;

    constructor(message: string, error: string, result?: unknown) {
        super(message);
        this.error = error;
        this.result = result;
    }
}
