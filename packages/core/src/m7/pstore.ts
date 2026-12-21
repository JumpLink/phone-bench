// The records of the last crashed boot, as the phone lists them.

import { _ } from '../i18n.js';
import { M7Error } from './errors.js';

// After the handover systemd-pstore.service moves the records out of the pstore
// into /var/lib/systemd/pstore (Unlink=yes), so an empty pstore falls back there.
const PSTORE_DIRS = ['/sys/fs/pstore', '/var/lib/systemd/pstore'];

/** Prints where the records are, and each record. */
export const LIST_PSTORE =
    'd=/sys/fs/pstore; mountpoint -q $d 2>/dev/null || mount -t pstore pstore $d 2>/dev/null; ' +
    '[ -n "$(ls $d 2>/dev/null)" ] || d=/var/lib/systemd/pstore; ' +
    'echo M7_PSTORE_DIR=$d; find $d -maxdepth 1 -type f 2>/dev/null';

/** Reads the answer to `LIST_PSTORE`. The names end up in a shell line and a host path, so only plain ones count. */
export function parsePstoreListing(output: string): { source: string; names: string[] } {
    const source = /^M7_PSTORE_DIR=(\S+)$/m.exec(output)?.[1];
    if (source === undefined || !PSTORE_DIRS.includes(source)) {
        throw new M7Error(_('the phone did not say where its pstore records are'));
    }
    const names = output
        .split('\n')
        .filter((line) => line.startsWith(`${source}/`))
        .map((line) => line.slice(source.length + 1))
        .filter((name) => /^[A-Za-z0-9_.-]+$/.test(name) && !/^\.+$/.test(name))
        .sort();
    return { source, names };
}

/** The panic line of a record, or null. */
export function panicLine(record: Uint8Array): string | null {
    return /Kernel panic - not syncing: [^\n]*/.exec(new TextDecoder().decode(record))?.[0] ?? null;
}
