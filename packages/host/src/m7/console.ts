// One shell command on the phone's USB console.
//
// It works with the initramfs' ash and with the getty's bash after the
// handover.

import GLib from 'gi://GLib';

import { INTERRUPT, M7Error, _, extractOutput, fmt, hasEnded, wrapCommand } from '@phone-bench/core';
import type { CommandOutput } from '@phone-bench/core';

import { TtyBusy } from '../tty.js';
import type { Tty } from '../tty.js';
import { M7_LEASE_ID, realM7Bench, requireTty } from './bench.js';
import type { M7Bench } from './bench.js';

const BUSY_SECONDS = 45;
/** The end marker fits in this many bytes, however the stream was cut. */
const MARKER_BYTES = 64;

/** What a console command did. */
export interface ConsoleRecord extends CommandOutput {
    readonly tty: string;
    readonly complete: boolean;
}

/** Opens the console and interrupts what runs there. The host's ModemManager opens every new ttyACM for ~30 s. */
export async function openConsole(path: string, bench: M7Bench): Promise<Tty> {
    const deadline = bench.now() + BUSY_SECONDS;
    let tty: Tty;
    for (;;) {
        try {
            tty = bench.openTty(path);
            break;
        } catch (error) {
            if (!(error instanceof TtyBusy)) throw error;
            if (bench.now() >= deadline) {
                throw new M7Error(
                    fmt(
                        _(
                            "{path} stays busy; the host's ModemManager probes a new ACM port for ~30 s (ID_MM_DEVICE_IGNORE in a host udev rule stops it)",
                        ),
                        { path },
                    ),
                );
            }
            await bench.sleep(1);
        }
    }
    try {
        await tty.write(INTERRUPT);
        await bench.sleep(0.2);
    } catch (error) {
        tty.close();
        throw error;
    }
    return tty;
}

/** Runs one command for a caller that already holds the lease. */
export async function runOnConsole(
    command: string,
    timeoutSeconds: number,
    path: string,
    bench: M7Bench,
): Promise<ConsoleRecord> {
    const nonce = GLib.uuid_string_random().slice(0, 8);
    const tty = await openConsole(path, bench);
    const chunks: number[] = [];
    try {
        while (tty.read().length > 0);
        await tty.write(wrapCommand(command, nonce));
        const deadline = bench.now() + timeoutSeconds;
        while (bench.now() < deadline) {
            const chunk = tty.read();
            if (chunk.length === 0) {
                await bench.sleep(0.05);
                continue;
            }
            for (const byte of chunk) chunks.push(byte);
            if (hasEnded(Uint8Array.from(chunks.slice(-(chunk.length + MARKER_BYTES))), nonce)) break;
        }
    } finally {
        tty.close();
    }
    const { output, rc } = extractOutput(Uint8Array.from(chunks), nonce);
    return { tty: path, rc, complete: rc !== null, output };
}

/** Runs one shell command on the phone and returns its output and exit code. */
export async function m7Console(
    command: string,
    timeoutSeconds = 30,
    bench: M7Bench = realM7Bench,
): Promise<ConsoleRecord> {
    // The phone's tty turns a carriage return into a line break too.
    if (/[\r\n]/.test(command)) throw new M7Error(_('one command line only'));
    return bench.lease(M7_LEASE_ID, 'phone-bench m7 console', () =>
        runOnConsole(command, timeoutSeconds, requireTty(bench), bench),
    );
}
