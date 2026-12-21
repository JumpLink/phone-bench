// The sys-botbase connection of the host: one TCP line at a time to the
// console, the address remembered in the config directory, and the saved
// screen JPEGs in the cache.
//
// The command vocabulary is in @phone-bench/core; this module is the socket,
// the config file and the screen files.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
    ALLOWED_COMMANDS,
    KEEP_SCREENS,
    LINE_ARGS,
    LINE_LIMIT,
    PORT,
    READ_TIMEOUT,
    SCREEN_LIMIT,
    SwitchRemoteError,
    _,
    decodeScreen,
    fmt,
    inputSteps,
    jpegSize,
    validateHost,
} from '@phone-bench/core';

import { cacheDir, configDir } from '../private-files.js';

/** `~/.config/phone-bench/switch-remote.json`, the console's last address. */
export function configPath(): string {
    return join(configDir(), 'switch-remote.json');
}

/** The remembered address, or undefined when there is none or it is invalid. */
export function savedHost(): string | undefined {
    let host: unknown;
    try {
        host = (JSON.parse(readFileSync(configPath(), 'utf8')) as { host?: unknown }).host;
    } catch {
        return undefined;
    }
    try {
        return validateHost(host);
    } catch {
        return undefined;
    }
}

export function saveHost(host: string): void {
    const path = configPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ host }));
}

/** The host to use and whether it was just given (and so is worth saving). */
export function resolveHost(host?: unknown): [string, boolean] {
    if (host) return [validateHost(host), true];
    const kept = savedHost();
    if (kept === undefined) {
        throw new SwitchRemoteError(
            _("no console address yet: pass host once, the console's IP on the WLAN"),
        );
    }
    return [kept, false];
}

/** A failure of the transport, before it becomes a SwitchRemoteError. */
export class TransportError extends Error {
    readonly kind: 'timeout' | 'refused' | 'resolve' | 'io' | 'closed';

    constructor(kind: TransportError['kind'], message: string) {
        super(message);
        this.name = 'TransportError';
        this.kind = kind;
    }
}

/** The byte pipe to sys-botbase: a real socket, or a scripted one in a test. */
export interface RemoteTransport {
    send(data: Uint8Array): void;
    receive(max: number): Uint8Array;
    close(): void;
}

/** Opens the console's port; a test hands over another one. */
export type Connector = (host: string, port: number, timeoutSeconds: number) => RemoteTransport;

class GioTransport implements RemoteTransport {
    private readonly connection: Gio.SocketConnection;

    constructor(connection: Gio.SocketConnection, timeoutSeconds: number) {
        this.connection = connection;
        this.connection.get_socket()?.set_timeout(Math.max(1, Math.ceil(timeoutSeconds)));
    }

    send(data: Uint8Array): void {
        this.connection.get_output_stream().write_all(data, null);
    }

    receive(max: number): Uint8Array {
        return new Uint8Array(this.connection.get_input_stream().read_bytes(max, null).get_data() ?? []);
    }

    close(): void {
        try {
            this.connection.close(null);
        } catch {
            // Already gone.
        }
    }
}

/** The real connector: a TCP connection to host:port with a timeout. */
export function gioConnect(host: string, port: number, timeoutSeconds: number): RemoteTransport {
    const client = new Gio.SocketClient();
    client.set_timeout(Math.max(1, Math.ceil(timeoutSeconds)));
    try {
        const connection = client.connect_to_host(host, port, null);
        return new GioTransport(connection, timeoutSeconds);
    } catch (error) {
        const failure = error as GLib.Error;
        const where = `${host}:${port}`;
        if (failure.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CONNECTION_REFUSED)) {
            throw new TransportError(
                'refused',
                fmt(
                    _(
                        '{where} refused the connection: sys-botbase is not installed on the console, or Atmosphère was not rebooted after it was copied',
                    ),
                    { where },
                ),
            );
        }
        if (failure.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.TIMED_OUT)) {
            throw new TransportError('timeout', fmt(_('connecting to {where} timed out'), { where }));
        }
        throw new TransportError(
            'io',
            fmt(_('cannot reach {where}: {error}: is the console on (not asleep) and on the same WLAN?'), {
                where,
                error: failure.message ?? String(error),
            }),
        );
    }
}

/** How a connection is configured. */
export interface RemoteOptions {
    port?: number;
    timeout?: number;
    remember?: boolean;
    connectTimeout?: number;
    connector?: Connector;
}

/** One TCP connection to sys-botbase. */
export class Remote {
    readonly host: string;
    readonly port: number;
    readonly timeout: number;
    private readonly remember: boolean;
    private readonly connectTimeout: number;
    private readonly connector: Connector;
    private transport: RemoteTransport | undefined;

    constructor(host: string, options: RemoteOptions = {}) {
        this.host = validateHost(host);
        this.port = options.port ?? PORT;
        this.timeout = options.timeout ?? READ_TIMEOUT;
        this.remember = options.remember ?? false;
        this.connectTimeout = options.connectTimeout ?? 5;
        this.connector = options.connector ?? gioConnect;
    }

    close(): void {
        if (this.transport !== undefined) {
            try {
                this.transport.close();
            } catch {
                // Already gone.
            }
            this.transport = undefined;
        }
    }

    private connect(): RemoteTransport {
        if (this.transport !== undefined) return this.transport;
        const transport = this.connector(this.host, this.port, this.connectTimeout);
        this.transport = transport;
        if (this.remember) saveHost(this.host);
        return transport;
    }

    private send(text: string): RemoteTransport {
        const word = text.split(' ', 1)[0] as string;
        if (!ALLOWED_COMMANDS.has(word) || !LINE_ARGS.test(text)) {
            throw new SwitchRemoteError(
                fmt(_("refusing the command '{word}': only input and screenshot are allowed"), { word }),
            );
        }
        const transport = this.connect();
        try {
            transport.send(new TextEncoder().encode(`${text}\r\n`));
        } catch (error) {
            this.close();
            throw new SwitchRemoteError(
                fmt(_('sending to {host} failed: {error}'), { host: this.host, error: describe(error) }),
            );
        }
        return transport;
    }

    /** Sends one line and does not wait: input commands print nothing. */
    command(text: string): void {
        this.send(text);
    }

    /** Sends one line and reads the answer up to its newline. */
    query(text: string, limit: number = LINE_LIMIT): string {
        const transport = this.send(text);
        const word = text.split(' ', 1)[0] as string;
        const data: number[] = [];
        try {
            for (;;) {
                if (data.includes(0x0a)) break;
                const part = transport.receive(65536);
                if (part.length === 0) {
                    throw new SwitchRemoteError(
                        fmt(_('{host} closed the connection before it answered'), { host: this.host }),
                    );
                }
                data.push(...part);
                if (data.length > limit) {
                    throw new SwitchRemoteError(
                        fmt(_('the answer to {word} is longer than {limit} bytes'), { word, limit }),
                    );
                }
            }
        } catch (error) {
            this.close();
            if (error instanceof SwitchRemoteError) throw error;
            if (error instanceof TransportError && error.kind === 'timeout') {
                throw new SwitchRemoteError(
                    fmt(_('no answer to {word} within {timeout} s'), {
                        word,
                        timeout: Math.round(this.timeout),
                    }),
                );
            }
            throw new SwitchRemoteError(
                fmt(_('reading from {host} failed: {error}'), { host: this.host, error: describe(error) }),
            );
        }
        const end = data.indexOf(0x0a);
        return new TextDecoder('ascii', { fatal: false }).decode(Uint8Array.from(data.slice(0, end))).trim();
    }
}

function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** The remote for one tool call: the address given once is remembered. */
export function openRemote(host?: unknown, options: RemoteOptions = {}): Remote {
    const [address, remember] = resolveHost(host);
    return new Remote(address, { ...options, remember });
}

/** `~/.cache/phone-bench/screens`. */
export function screensDir(): string {
    return join(cacheDir(), 'screens');
}

/** Keeps only the newest screens. */
export function pruneScreens(directory: string, keep: number = KEEP_SCREENS): void {
    const files = readdirSync(directory)
        .filter((name) => name.endsWith('.jpg'))
        .sort();
    for (const old of files.slice(0, Math.max(files.length - keep, 0))) {
        try {
            unlinkSync(join(directory, old));
        } catch {
            // A file another process removed is fine.
        }
    }
}

/** Writes a screen JPEG under a timestamped name and prunes the old ones. */
export function saveScreen(data: Uint8Array, directory?: string, keep: number = KEEP_SCREENS): string {
    const target = directory ?? screensDir();
    mkdirSync(target, { recursive: true });
    const now = GLib.DateTime.new_now_local();
    const stamp = `${now.format('%Y%m%d-%H%M%S') ?? ''}-${String(now.get_microsecond()).padStart(6, '0')}`;
    const path = join(target, `${stamp}.jpg`);
    writeFileSync(path, data);
    pruneScreens(target, keep);
    return path;
}

/** What a status call answers. */
export function remoteStatus(host?: unknown, remote?: Remote): Record<string, unknown> {
    const connection = remote ?? openRemote(host);
    try {
        return {
            host: connection.host,
            port: connection.port,
            version: connection.query('getVersion'),
            charge: connection.query('charge'),
            title_id: connection.query('getTitleID'),
        };
    } finally {
        connection.close();
    }
}

/** Takes a screen capture, saves it and measures it. */
export function screenshot(host?: unknown, directory?: string, remote?: Remote): Record<string, unknown> {
    const connection = remote ?? openRemote(host);
    try {
        const data = decodeScreen(connection.query('pixelPeek', SCREEN_LIMIT));
        const path = saveScreen(data, directory);
        const result: Record<string, unknown> = { host: connection.host, path, bytes: data.length };
        const size = jpegSize(data);
        if (size !== undefined) {
            result.width = size[0];
            result.height = size[1];
        }
        return result;
    } finally {
        connection.close();
    }
}

/** Sends the steps of a switch_input call and reports them. */
export function sendInput(
    args: Record<string, unknown>,
    host?: unknown,
    remote?: Remote,
    sleep: (seconds: number) => void = (seconds) => GLib.usleep(Math.round(seconds * 1_000_000)),
): Record<string, unknown> {
    const steps = inputSteps(args);
    const connection = remote ?? openRemote(host);
    try {
        for (const step of steps) {
            if (typeof step === 'number') sleep(step / 1000);
            else connection.command(step);
        }
        return {
            host: connection.host,
            sent: steps.map((step) => (typeof step === 'number' ? `wait ${step} ms` : step)),
        };
    } finally {
        connection.close();
    }
}
