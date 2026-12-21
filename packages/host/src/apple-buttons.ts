// The Pico button box of the bench: a serial line that takes one command
// per line and answers with output lines and a final "ready".
//
// WHY THIS IS THE HOST'S: it opens a tty and reads from it. The reply format
// is the box's own protocol, but it is a handful of lines, so the parsing
// stays next to the read that feeds it.
//
// THE READ IS A LOOP, NOT A SELECT. GJS has no select(2); a non-blocking read
// that returns nothing is retried until the deadline. The deadline is the
// same timeout the Python bench gives select.

import { closeSync, openSync, readSync, readdirSync, writeSync, constants } from 'node:fs';
import { join } from 'node:path';

import { AppleDfuError, _, fmt } from '@phone-bench/core';

import { runProgram } from './program.js';

/** The line the button box ends every reply with. */
export const PICO_READY = 'ready';

/** Where the Pico usually shows up when udev has no by-id link. */
export const PICO_PORT_FALLBACK = '/dev/ttyACM0';

/** The part of a serial stream the button box needs. */
export interface PicoStream {
    fileno(): number;
    write(data: Uint8Array): number;
    /** Reads what is there, or null when nothing is (non-blocking). */
    read(max: number): Uint8Array | null;
    close(): void;
}

/**
 * Finds the Pico's USB serial port.
 *
 * MicroPython shows up under /dev/serial/by-id with its board name in the
 * link, so the first link that names it is the box.
 */
export function findPicoPort(root = '/dev/serial/by-id'): string {
    let names: string[];
    try {
        names = readdirSync(root).sort();
    } catch {
        return PICO_PORT_FALLBACK;
    }
    for (const name of names) {
        if (name.includes('MicroPython') || name.includes('Pico')) return join(root, name);
    }
    return PICO_PORT_FALLBACK;
}

/**
 * Opens the Pico's serial port raw and non-blocking.
 *
 * `stty` sets the line discipline: without raw mode the tty echoes and
 * buffers lines, and the box's answers arrive mangled.
 */
export function openPico(port: string): PicoStream {
    const fd = openSync(port, constants.O_RDWR | constants.O_NOCTTY | constants.O_NONBLOCK);
    runProgram(['stty', '-F', port, 'raw', '-echo']);
    return {
        fileno: () => fd,
        write: (data) => writeSync(fd, data),
        read: (max) => {
            const buffer = new Uint8Array(max);
            try {
                const count = readSync(fd, buffer);
                return count === 0 ? null : buffer.subarray(0, count);
            } catch (error) {
                if ((error as { code?: string }).code === 'EAGAIN') return null;
                throw error;
            }
        },
        close: () => closeSync(fd),
    };
}

/** One command and what the box answered to it. */
export interface PicoReply {
    readonly command: string;
    readonly output: readonly string[];
}

/** What sending commands to the box needs. */
export interface PicoOptions {
    readonly commands: readonly string[];
    readonly port?: string;
    readonly timeout?: number;
    readonly openSerial?: (port: string) => PicoStream;
    readonly clock?: () => number;
    readonly sleep?: (milliseconds: number) => void;
}

/**
 * Sends lines to the Pico button box and collects its replies.
 *
 * Every command is answered by output lines and a final "ready" line, so a
 * reply is complete when "ready" arrives or the timeout passes.
 */
export function picoButtons(options: PicoOptions): { port: string; commands: PicoReply[] } {
    const port = options.port ?? findPicoPort();
    const timeout = options.timeout ?? 60;
    const clock = options.clock ?? (() => Date.now() / 1000);
    const sleep = options.sleep ?? (() => {});
    const openSerial = options.openSerial ?? openPico;

    let stream: PicoStream;
    try {
        stream = openSerial(port);
    } catch (error) {
        throw new AppleDfuError(
            fmt(_('cannot open the button box at {port}: {error}'), {
                port,
                error: (error as { message?: string }).message ?? String(error),
            }),
        );
    }

    const replies: PicoReply[] = [];
    let buffered = new Uint8Array(0);
    const append = (chunk: Uint8Array): void => {
        const joined = new Uint8Array(buffered.length + chunk.length);
        joined.set(buffered);
        joined.set(chunk, buffered.length);
        buffered = joined;
    };

    try {
        for (const command of options.commands) {
            stream.write(new TextEncoder().encode(`${command}\n`));
            const deadline = clock() + timeout;
            const lines: string[] = [];
            for (;;) {
                while (!buffered.includes(0x0a)) {
                    const remaining = deadline - clock();
                    if (remaining <= 0) {
                        throw new AppleDfuError(
                            fmt(_('the button box did not answer within {seconds} s'), {
                                seconds: Math.trunc(timeout),
                            }),
                        );
                    }
                    const chunk = stream.read(256);
                    if (chunk === null) {
                        // Nothing yet; a short pause stands in for select.
                        sleep(Math.min(Math.max(remaining * 1000, 1), 10));
                        continue;
                    }
                    if (chunk.length === 0) {
                        throw new AppleDfuError(_('the button box closed the connection'));
                    }
                    append(chunk);
                }
                const at = buffered.indexOf(0x0a);
                const line = buffered.subarray(0, at);
                buffered = buffered.subarray(at + 1);
                const text = new TextDecoder('utf-8', { fatal: false }).decode(line).trim();
                if (text === '') continue;
                if (text === PICO_READY) break;
                lines.push(text);
            }
            replies.push({ command, output: lines });
        }
    } finally {
        stream.close();
    }
    return { port, commands: replies };
}
