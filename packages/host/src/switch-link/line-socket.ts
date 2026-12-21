// A TCP connection that speaks in lines, with a deadline for every step.
//
// WHY ASYNCHRONOUS GIO. The deadline is a Cancellable that a timer fires, so a
// console that fell asleep ends as an error and not as a hung bench.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

/** What went wrong on the socket; the caller finds the words for its own server. */
export type SocketProblem = 'refused' | 'unresolved' | 'timeout' | 'closed' | 'too-long' | 'failed';

export class SocketError extends Error {
    constructor(
        readonly problem: SocketProblem,
        message: string,
    ) {
        super(message);
        this.name = 'SocketError';
    }
}

type Started<T> = (cancellable: Gio.Cancellable, done: (finish: () => T) => void) => void;

/** Runs one asynchronous GIO call and gives up after `timeoutMs`. */
function withDeadline<T>(timeoutMs: number, start: Started<T>): Promise<T> {
    const cancellable = new Gio.Cancellable();
    const timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
        cancellable.cancel();
        return GLib.SOURCE_REMOVE;
    });
    return new Promise<T>((resolve, reject) => {
        start(cancellable, (finish) => {
            const timedOut = cancellable.is_cancelled();
            if (!timedOut) GLib.source_remove(timer);
            try {
                resolve(finish());
            } catch (error) {
                reject(timedOut ? new SocketError('timeout', 'timed out') : described(error));
            }
        });
    });
}

function described(error: unknown): SocketError {
    const message = error instanceof Error ? error.message : String(error);
    const gerror = error as GLib.Error;
    if (typeof gerror.matches === 'function') {
        if (gerror.matches(Gio.io_error_quark(), Gio.IOErrorEnum.CONNECTION_REFUSED)) {
            return new SocketError('refused', message);
        }
        if (gerror.domain === Gio.resolver_error_quark()) return new SocketError('unresolved', message);
    }
    return new SocketError('failed', message);
}

export class LineSocket {
    private rest = new Uint8Array(0);

    private constructor(
        private readonly connection: Gio.SocketConnection,
        private readonly timeoutMs: number,
    ) {}

    static async connect(
        host: string,
        port: number,
        connectTimeoutMs: number,
        timeoutMs: number,
    ): Promise<LineSocket> {
        const client = new Gio.SocketClient({ enable_proxy: false });
        const address = Gio.NetworkAddress.new(host, port);
        const connection = await withDeadline<Gio.SocketConnection>(connectTimeoutMs, (cancellable, done) =>
            client.connect_async(address, cancellable, (_source, result) =>
                done(() => client.connect_finish(result)),
            ),
        );
        return new LineSocket(connection, timeoutMs);
    }

    /** Sends text as it is; the caller adds the line end its server wants. */
    send(text: string): void {
        try {
            this.connection.get_output_stream().write_all(new TextEncoder().encode(text), null);
        } catch (error) {
            throw described(error);
        }
    }

    /** Drops what arrived but was not read: the end of an answer nobody asked for. */
    discard(): void {
        this.rest = new Uint8Array(0);
    }

    /** The next line without its line end. `timeoutMs` counts from the last byte that arrived. */
    async readLine(limit: number, timeoutMs: number = this.timeoutMs): Promise<string> {
        const parts: Uint8Array[] = [];
        let length = 0;
        let part = this.rest;
        for (;;) {
            const end = part.indexOf(0x0a);
            const wanted = end < 0 ? part : part.subarray(0, end);
            parts.push(wanted);
            length += wanted.length;
            if (length > limit) throw new SocketError('too-long', `a line longer than ${limit} bytes`);
            if (end >= 0) {
                this.rest = part.slice(end + 1);
                break;
            }
            part = await this.receive(timeoutMs);
        }
        const line = new Uint8Array(length);
        let offset = 0;
        for (const piece of parts) {
            line.set(piece, offset);
            offset += piece.length;
        }
        return new TextDecoder().decode(line).replace(/\r+$/, '');
    }

    close(): void {
        try {
            this.connection.close(null);
        } catch {
            // The peer is gone; there is nothing left to close.
        }
    }

    private async receive(timeoutMs: number): Promise<Uint8Array<ArrayBuffer>> {
        const input = this.connection.get_input_stream();
        const bytes = await withDeadline<GLib.Bytes>(timeoutMs, (cancellable, done) =>
            input.read_bytes_async(65536, GLib.PRIORITY_DEFAULT, cancellable, (_source, result) =>
                done(() => input.read_bytes_finish(result)),
            ),
        );
        if (bytes.get_size() === 0) throw new SocketError('closed', 'the peer closed the connection');
        return Uint8Array.from(bytes.toArray());
    }
}
