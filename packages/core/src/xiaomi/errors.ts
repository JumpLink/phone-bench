// The error the Xiaomi parts raise.
//
// WHY A CLASS OF ITS OWN. The account server, the unlock server and the
// phone each refuse in their own way, and every refusal has to be told
// apart from a bug in the bench. One class for all of them means the CLI
// can print a refusal as a refusal, and the message is always the
// server's own words, never a parameter: the signed requests carry the
// session key, and an exception ends up in logs.

/** The account, the unlock server or the phone did not do what the step needs. */
export class XiaomiError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'XiaomiError';
    }
}
