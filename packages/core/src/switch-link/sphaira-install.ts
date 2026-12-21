// Installing over USB: the host hands files to the console.
//
// The console drives: it gets the list of names, opens one by its index and
// asks for blocks by offset and size, in any order.

import { _, fmt } from '../i18n.js';
import { concatBytes, utf8 } from '../xiaomi/digest.js';
import { crc32c } from './crc32c.js';
import { SphairaError } from './errors.js';
import {
    CMD_OPEN,
    CMD_QUIT,
    MAX_BLOCK,
    RESULT_ERROR,
    RESULT_OK,
    fromHalves,
    highHalf,
    lowHalf,
    readHeader,
    sendResult,
} from './sphaira-packet.js';
import type { SphairaLink, SphairaProgress } from './sphaira-packet.js';

/** The kinds of file Sphaira installs. */
export const INSTALLABLE: readonly string[] = ['.nsp', '.xci', '.nsz', '.xcz', '.msp'];

/** An open file; `read` throws when the file cannot be read there. */
export interface OpenFile {
    readonly size: number;
    /** Up to `length` bytes from `offset`, fewer at the end of the file. */
    read(offset: number, length: number): Uint8Array;
    close(): void;
}

/** A file the console may ask for. */
export interface OfferedFile {
    readonly name: string;
    open(): OpenFile;
}

export interface InstallReport {
    readonly offered: string[];
    /** What the console opened, in its order. */
    readonly opened: string[];
}

export async function serveInstall(
    link: SphairaLink,
    files: readonly OfferedFile[],
    progress: SphairaProgress = () => undefined,
): Promise<InstallReport> {
    await readHeader(link);
    const table = concatBytes(...files.map((file) => utf8(`${file.name}\n`)));
    await sendResult(link, RESULT_OK, table.length);
    await link.write(table);
    const opened: string[] = [];
    for (;;) {
        const [command, index] = await readHeader(link);
        if (command === CMD_QUIT) {
            await sendResult(link, RESULT_OK);
            break;
        }
        if (command !== CMD_OPEN) {
            await sendResult(link, RESULT_ERROR);
            throw new SphairaError(fmt(_('unknown command {command} from the console'), { command }));
        }
        const file = files[index];
        const open = file === undefined ? undefined : tryOr(() => file.open());
        if (file === undefined || open === undefined) {
            await sendResult(link, RESULT_ERROR);
            continue;
        }
        opened.push(file.name);
        try {
            await sendFile(link, file.name, open, progress);
        } finally {
            open.close();
        }
    }
    return { offered: files.map((file) => file.name), opened };
}

function tryOr<T>(action: () => T): T | undefined {
    try {
        return action();
    } catch {
        return undefined;
    }
}

async function sendFile(
    link: SphairaLink,
    name: string,
    file: OpenFile,
    progress: SphairaProgress,
): Promise<void> {
    // The first word holds the size's high 16 bits (the flag bits above are all
    // zero: random access), the second the low 32.
    await sendResult(link, RESULT_OK, highHalf(file.size) & 0xffff, lowHalf(file.size));
    let sent = 0;
    for (;;) {
        const [high, low, length] = await readHeader(link);
        const offset = fromHalves(high, low);
        if (offset === 0 && length === 0) {
            await sendResult(link, RESULT_OK);
            return;
        }
        if (length > MAX_BLOCK) {
            await sendResult(link, RESULT_ERROR);
            throw new SphairaError(fmt(_('the console asked for {length} bytes at once'), { length }));
        }
        const block = tryOr(() => file.read(offset, length));
        if (block === undefined) {
            await sendResult(link, RESULT_ERROR);
            continue;
        }
        await sendResult(link, RESULT_OK, block.length, crc32c(block));
        await link.write(block);
        sent += block.length;
        progress(name, Math.min(sent, file.size), file.size);
    }
}
