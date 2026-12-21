// Looking at the Switch's screen and pressing its buttons through sys-botbase.
//
// That is enough to navigate Sphaira from the host: take a screenshot, press a
// button, take the next one.

import {
    BOTBASE_PORT,
    SCREEN_LIMIT,
    SwitchRemoteError,
    _,
    decodeScreen,
    fmt,
    inputSteps,
    jpegSize,
    requireAllowedLine,
} from '@phone-bench/core';

import { resolveHost, saveHost, validateHost } from './console-address.js';
import { LineSocket, SocketError } from './line-socket.js';
import { saveScreen } from './screens.js';

const LINE_LIMIT = 256;

export interface RemoteOptions {
    readonly port?: number;
    readonly timeoutMs?: number;
    readonly connectTimeoutMs?: number;
    /** Keeps the address once a connection stood. */
    readonly remember?: boolean;
}

/** One TCP connection to sys-botbase; it is made by the first line that is sent. */
export class SwitchRemote {
    readonly host: string;
    readonly port: number;
    private readonly timeoutMs: number;
    private readonly connectTimeoutMs: number;
    private readonly remember: boolean;
    private socket: LineSocket | undefined;

    constructor(host: string, options: RemoteOptions = {}) {
        this.host = validateHost(host);
        this.port = options.port ?? BOTBASE_PORT;
        this.timeoutMs = options.timeoutMs ?? 15_000;
        this.connectTimeoutMs = options.connectTimeoutMs ?? 5000;
        this.remember = options.remember ?? false;
    }

    /** The kept address or a given one, which is then kept. */
    static open(host?: string, options: RemoteOptions = {}): SwitchRemote {
        const found = resolveHost(host);
        return new SwitchRemote(found.host, { remember: found.given, ...options });
    }

    get connected(): boolean {
        return this.socket !== undefined;
    }

    close(): void {
        this.socket?.close();
        this.socket = undefined;
    }

    /** Sends one line and does not wait: input commands print nothing. */
    async command(line: string): Promise<void> {
        await this.send(line);
    }

    /** Sends one line and reads the answer. */
    async query(line: string, limit: number = LINE_LIMIT): Promise<string> {
        const socket = await this.send(line);
        const word = line.split(' ', 1)[0] as string;
        try {
            return (await socket.readLine(limit)).trim();
        } catch (error) {
            this.close();
            throw this.answerProblem(error, word, limit);
        }
    }

    private async send(line: string): Promise<LineSocket> {
        requireAllowedLine(line);
        this.socket ??= await this.connect();
        this.socket.discard();
        try {
            this.socket.send(`${line}\r\n`);
        } catch (error) {
            this.close();
            throw new SwitchRemoteError(
                fmt(_('sending to {host} failed: {error}'), { host: this.host, error: reason(error) }),
            );
        }
        return this.socket;
    }

    private async connect(): Promise<LineSocket> {
        const { host, port } = this;
        let socket: LineSocket;
        try {
            socket = await LineSocket.connect(host, port, this.connectTimeoutMs, this.timeoutMs);
        } catch (error) {
            const where = `${host}:${port}`;
            const problem = error instanceof SocketError ? error.problem : 'failed';
            if (problem === 'refused') {
                throw new SwitchRemoteError(
                    fmt(
                        _(
                            '{where} refused the connection: sys-botbase is not installed on the console, or Atmosphère was not rebooted after it was copied',
                        ),
                        { where },
                    ),
                );
            }
            if (problem === 'unresolved') {
                throw new SwitchRemoteError(
                    fmt(_('cannot resolve {host}: {error}'), { host, error: reason(error) }),
                );
            }
            throw new SwitchRemoteError(
                fmt(
                    _('cannot reach {where}: {error}: is the console on (not asleep) and on the same WLAN?'),
                    { where, error: reason(error) },
                ),
            );
        }
        if (this.remember) saveHost(host);
        return socket;
    }

    private answerProblem(error: unknown, command: string, limit: number): SwitchRemoteError {
        const { host } = this;
        switch (error instanceof SocketError ? error.problem : 'failed') {
            case 'timeout':
                return new SwitchRemoteError(
                    fmt(_('no answer to {command} within {seconds} s'), {
                        command,
                        seconds: this.timeoutMs / 1000,
                    }),
                );
            case 'closed':
                return new SwitchRemoteError(
                    fmt(_('{host} closed the connection before it answered'), { host }),
                );
            case 'too-long':
                return new SwitchRemoteError(
                    fmt(_('the answer to {command} is longer than {limit} bytes'), { command, limit }),
                );
            default:
                return new SwitchRemoteError(
                    fmt(_('reading from {host} failed: {error}'), { host, error: reason(error) }),
                );
        }
    }
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function using<T>(remote: SwitchRemote, work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } finally {
        remote.close();
    }
}

export interface RemoteStatus {
    readonly host: string;
    readonly port: number;
    readonly version: string;
    readonly charge: string;
    readonly title_id: string;
}

export function switchRemoteStatus(remote: SwitchRemote): Promise<RemoteStatus> {
    return using(remote, async () => ({
        host: remote.host,
        port: remote.port,
        version: await remote.query('getVersion'),
        charge: await remote.query('charge'),
        title_id: await remote.query('getTitleID'),
    }));
}

export interface ScreenRecord {
    readonly host: string;
    readonly path: string;
    readonly bytes: number;
    readonly width?: number;
    readonly height?: number;
}

/** Takes a screenshot and saves it as a JPEG. */
export function switchScreenshot(remote: SwitchRemote, directory?: string): Promise<ScreenRecord> {
    return using(remote, async () => {
        const data = decodeScreen(await remote.query('pixelPeek', SCREEN_LIMIT));
        const path = saveScreen(data, directory);
        return { host: remote.host, path, bytes: data.length, ...jpegSize(data) };
    });
}

const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Presses, holds or touches; checks all of it before the first line is sent. */
export async function switchInput(
    args: Readonly<Record<string, unknown>>,
    open: () => SwitchRemote,
    sleep: (ms: number) => Promise<void> = sleepMs,
): Promise<{ host: string; sent: string[] }> {
    const steps = inputSteps(args);
    const remote = open();
    return using(remote, async () => {
        for (const step of steps) {
            if (typeof step === 'number') await sleep(step);
            else await remote.command(step);
        }
        return {
            host: remote.host,
            sent: steps.map((step) => (typeof step === 'number' ? `wait ${step} ms` : step)),
        };
    });
}
