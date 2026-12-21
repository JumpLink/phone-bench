// One authenticated connection to Sphaira's bench channel, and what it is used for.

import {
    BenchChannelError,
    BenchReplyError,
    _,
    benchMac,
    benchRequestLine,
    fmt,
    greetingNonce,
    parseBenchReply,
} from '@phone-bench/core';

import { runningJobs } from '../jobs.js';
import { runProgram } from '../program.js';
import { loadBenchKey } from './bench-key.js';
import { benchPort, resolveHost, validateHost } from './console-address.js';
import { LineSocket, SocketError } from './line-socket.js';
import { startUsbJob, usbJobsRoot } from './usb-job.js';

/** The console takes and sends lines of 4096 bytes at most, except for its title list. */
const LINE_LIMIT = 4096;
/** TITLES is one line with every title, and the console gives itself 60 s to collect them. */
const TITLES_LIMIT = 4 << 20;
const TITLES_TIMEOUT_MS = 75_000;

export interface BenchOptions {
    readonly key?: Uint8Array;
    readonly port?: number;
    readonly timeoutMs?: number;
    readonly connectTimeoutMs?: number;
}

export class BenchChannel {
    readonly host: string;
    readonly port: number;
    private readonly key: Uint8Array;
    private readonly timeoutMs: number;
    private readonly connectTimeoutMs: number;
    private socket: LineSocket | undefined;

    constructor(host: string, options: BenchOptions = {}) {
        this.host = validateHost(host);
        this.port = options.port ?? benchPort();
        this.key = options.key ?? loadBenchKey();
        this.timeoutMs = options.timeoutMs ?? 15_000;
        this.connectTimeoutMs = options.connectTimeoutMs ?? 5000;
    }

    static open(host?: string, options: BenchOptions = {}): BenchChannel {
        return new BenchChannel(resolveHost(host).host, options);
    }

    close(): void {
        this.socket?.close();
        this.socket = undefined;
    }

    async connect(): Promise<void> {
        if (this.socket !== undefined) return;
        this.socket = await this.dial();
        try {
            await this.authenticate();
        } catch (error) {
            this.close();
            throw error;
        }
    }

    /** Sends one command of the allowlist and returns the object of its answer. */
    async call(command: string, ...args: readonly string[]): Promise<Record<string, unknown>> {
        const line = benchRequestLine(command, ...args);
        await this.connect();
        try {
            this.send(line);
            const titles = command === 'TITLES';
            const answer = titles
                ? await this.line(TITLES_LIMIT, Math.max(this.timeoutMs, TITLES_TIMEOUT_MS))
                : await this.line();
            return parseBenchReply(command, answer);
        } catch (error) {
            // A refusal leaves the connection usable; anything else does not.
            if (!(error instanceof BenchReplyError)) this.close();
            throw error;
        }
    }

    private async dial(): Promise<LineSocket> {
        const where = `${this.host}:${this.port}`;
        try {
            return await LineSocket.connect(this.host, this.port, this.connectTimeoutMs, this.timeoutMs);
        } catch (error) {
            const problem = error instanceof SocketError ? error.problem : 'failed';
            if (problem === 'refused') {
                throw new BenchChannelError(
                    fmt(
                        _(
                            '{where} refused the connection: the console does not run the Bench build of Sphaira',
                        ),
                        { where },
                    ),
                );
            }
            if (problem === 'timeout') {
                throw new BenchChannelError(fmt(_('connecting to {where} timed out'), { where }));
            }
            throw new BenchChannelError(
                fmt(_('cannot reach {where}: {error}'), { where, error: (error as Error).message }),
            );
        }
    }

    private async authenticate(): Promise<void> {
        const greeting = await this.line();
        const nonce = greetingNonce(greeting);
        if (nonce === undefined) {
            this.refuseIfBusy(greeting);
            throw new BenchChannelError(
                fmt(_('{where} is not a Sphaira bench channel: {greeting}'), {
                    where: `${this.host}:${this.port}`,
                    greeting: JSON.stringify(greeting.slice(0, 60)),
                }),
            );
        }
        this.send(`AUTH ${benchMac(this.key, nonce)}`);
        const answer = await this.line();
        this.refuseIfBusy(answer);
        try {
            parseBenchReply('AUTH', answer);
        } catch (error) {
            if (!(error instanceof BenchReplyError)) throw error;
            throw new BenchChannelError(
                _("authentication failed: the console's /config/sphaira/bench.key differs from the host key"),
            );
        }
    }

    /** The console tells a second client that it is busy instead of greeting it. */
    private refuseIfBusy(line: string): void {
        try {
            parseBenchReply('AUTH', line);
        } catch (error) {
            if (error instanceof BenchReplyError && error.error === 'busy') {
                throw new BenchChannelError(_('the console serves another bench client right now'));
            }
        }
    }

    private send(line: string): void {
        try {
            this.socket?.send(`${line}\n`);
        } catch (error) {
            throw new BenchChannelError(
                fmt(_('sending to {host} failed: {error}'), {
                    host: this.host,
                    error: (error as Error).message,
                }),
            );
        }
    }

    private async line(limit: number = LINE_LIMIT, timeoutMs: number = this.timeoutMs): Promise<string> {
        const { host } = this;
        try {
            return await (this.socket as LineSocket).readLine(limit, timeoutMs);
        } catch (error) {
            switch (error instanceof SocketError ? error.problem : 'failed') {
                case 'timeout':
                    throw new BenchChannelError(
                        fmt(_('no answer from {host} within {seconds} s'), {
                            host,
                            seconds: timeoutMs / 1000,
                        }),
                    );
                case 'closed':
                    throw new BenchChannelError(
                        fmt(_('{host} closed the connection before it answered'), { host }),
                    );
                case 'too-long':
                    throw new BenchChannelError(
                        fmt(_('{host} sent a line longer than {limit} bytes'), { host, limit }),
                    );
                default:
                    throw new BenchChannelError(
                        fmt(_('reading from {host} failed: {error}'), {
                            host,
                            error: (error as Error).message,
                        }),
                    );
            }
        }
    }
}

type OpenBench = () => BenchChannel;

async function using<T>(open: OpenBench, work: (bench: BenchChannel) => Promise<T>): Promise<T> {
    const bench = open();
    try {
        return await work(bench);
    } finally {
        bench.close();
    }
}

export const benchChannelStatus = (open: OpenBench) =>
    using(open, async (bench) => ({
        host: bench.host,
        port: bench.port,
        ping: await bench.call('PING'),
        status: await bench.call('STATUS'),
    }));

export interface TitleList {
    readonly total: number;
    readonly count: number;
    readonly titles: unknown[];
}

/** The titles on the console; `match` keeps those whose id or name contains it. */
export async function benchTitles(open: OpenBench, match = ''): Promise<TitleList> {
    const { titles } = await using(open, (bench) => bench.call('TITLES'));
    if (!Array.isArray(titles)) {
        throw new BenchChannelError(_("the console's TITLES answer has no titles list"));
    }
    const needle = match.trim().toLowerCase();
    const found =
        needle === ''
            ? titles
            : titles.filter((title: { id?: unknown; name?: unknown } | null) =>
                  `${String(title?.id ?? '')} ${String(title?.name ?? '')}`.toLowerCase().includes(needle),
              );
    return { total: titles.length, count: found.length, titles: found };
}

export const benchMtp = (open: OpenBench, enabled: boolean) =>
    using(open, (bench) => bench.call('MTP', enabled ? 'on' : 'off'));

export const benchReboot = (open: OpenBench) => using(open, (bench) => bench.call('REBOOT', 'payload'));

/** The background jobs as the two calls below use them. */
export interface JobControl {
    readonly start: typeof startUsbJob;
    readonly stop: (pid: unknown) => void;
    /** Whether another USB job runs. */
    readonly busy: () => boolean;
}

const REAL_JOBS: JobControl = {
    start: startUsbJob,
    stop(pid) {
        if (typeof pid === 'number' && pid > 1) runProgram(['kill', '-TERM', String(pid)]);
    },
    busy: () => runningJobs(usbJobsRoot()).length > 0,
};

/** Starts the host's export job first, then tells the console to begin sending. */
export async function benchExport(
    open: OpenBench,
    request: { titleId: string; what: string; folder: string; waitSeconds?: number },
    jobs: JobControl = REAL_JOBS,
): Promise<{ job: unknown; console: Record<string, unknown> }> {
    const { titleId, what, folder, waitSeconds } = request;
    benchRequestLine('EXPORT', titleId, what);
    const started = jobs.start('export', { folder }, { waitSeconds });
    try {
        const reply = await using(open, (bench) => bench.call('EXPORT', titleId, what));
        return { job: started.job, console: reply };
    } catch (error) {
        jobs.stop(started.pid);
        throw error;
    }
}

/**
 * Opens the console's USB install screen, then starts the host's install job.
 *
 * The job waits for 057e:3000 to appear, which it does once the screen is open,
 * so the order is safe. The paths and the job slot are checked first, so that
 * neither a typo nor another job leaves the screen open.
 */
export async function benchInstall(
    open: OpenBench,
    request: { paths: readonly string[]; waitSeconds?: number },
    jobs: JobControl = REAL_JOBS,
): Promise<{ job: unknown; console: Record<string, unknown> }> {
    const { paths, waitSeconds } = request;
    jobs.start('install', { paths }, { waitSeconds, dryRun: true });
    if (jobs.busy()) throw new BenchChannelError(_('a USB job is still running'));
    const reply = await using(open, (bench) => bench.call('INSTALL', 'usb'));
    const started = jobs.start('install', { paths }, { waitSeconds });
    return { job: started.job, console: reply };
}
