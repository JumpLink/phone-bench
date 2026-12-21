// A serial console of a device, e.g. /dev/ttyACM0, opened raw.
//
// WHY NOT `node:fs`. The open needs O_NONBLOCK, or it waits for a carrier,
// and the caller has to tell a busy port from a broken one. node:fs reports
// EBUSY as ENXIO here, so this file opens the descriptor itself.
//
// WHY `stty`. GJS has no termios. `stty` gets our open descriptor as its
// stdin rather than the path: it cannot meet a port that another program
// locked in between, and the settings hold for as long as we have it open.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GioUnix from 'gi://GioUnix';

import { BenchError, _, fmt } from '@phone-bench/core';

import { runProgram } from './program.js';

// O_RDWR | O_NOCTTY | O_NONBLOCK | O_CLOEXEC on Linux.
const OPEN_FLAGS = 0o2 | 0o400 | 0o4000 | 0o2000000;

// What Python's `tty.setraw` clears and sets, and no echo. In cooked mode the
// host's own echo sends the phone's output back into the phone's shell as
// keystrokes.
const RAW = 'raw -echo -echoe -echok -echonl -iexten -noflsh -tostop cs8 -parenb'.split(' ');

const POLL_SECONDS = 0.05;
const WRITE_SECONDS = 10;

/** Waits; the main loop runs on. */
export function sleepSeconds(seconds: number): Promise<void> {
    return new Promise((resolve) => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.round(seconds * 1000), () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
}

/** Another program holds the port. */
export class TtyBusy extends BenchError {}

/** An open console. */
export interface Tty {
    write(text: string): Promise<void>;
    /** What has arrived; empty when nothing has. */
    read(): Uint8Array;
    close(): void;
}

/** Opens a console once; `TtyBusy` when another program has locked it. */
export function openTty(path: string): Tty {
    const fd = GLib.open(path, OPEN_FLAGS, 0);
    if (fd < 0) throw openFailure(path);
    // The launcher owns the descriptor from here on: it gives it to stty, and its close() closes it.
    const owner = new Gio.SubprocessLauncher({
        flags: Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_PIPE,
    });
    owner.take_stdin_fd(fd);
    try {
        const stty = owner.spawnv(['stty', ...RAW]);
        const [, , problem] = stty.communicate_utf8(null, null);
        if (!stty.get_successful()) {
            throw new BenchError(fmt(_('cannot set up {path}: {error}'), { path, error: problem.trim() }));
        }
    } catch (error) {
        owner.close();
        throw error;
    }
    const input = new GioUnix.InputStream({ fd, close_fd: false });
    const output = new GioUnix.OutputStream({ fd, close_fd: false });
    const lost = (error: unknown): BenchError =>
        new BenchError(fmt(_('the console {path} went away: {error}'), { path, error: String(error) }));
    return {
        async write(text) {
            let rest = new TextEncoder().encode(text);
            for (let waited = 0; rest.length > 0;) {
                if (output.is_writable()) {
                    try {
                        rest = rest.slice(output.write_bytes(new GLib.Bytes(rest), null));
                    } catch (error) {
                        throw lost(error);
                    }
                } else if (waited >= WRITE_SECONDS) {
                    throw new BenchError(fmt(_('the console {path} takes no input'), { path }));
                } else {
                    await sleepSeconds(POLL_SECONDS);
                    waited += POLL_SECONDS;
                }
            }
        },
        read() {
            if (!input.is_readable()) return new Uint8Array(0);
            try {
                return input.read_bytes(65536, null).toArray();
            } catch (error) {
                throw lost(error);
            }
        },
        close: () => owner.close(),
    };
}

/** Says why the open failed. GLib hides errno, but stty opens the port the same way and names the reason. */
function openFailure(path: string): BenchError {
    const { stderr } = runProgram(['env', 'LC_ALL=C', 'stty', '-F', path]);
    if (stderr.includes('resource busy')) return new TtyBusy(fmt(_('{path} is busy'), { path }));
    return new BenchError(fmt(_('cannot open {path}: {error}'), { path, error: stderr.trim() }));
}
