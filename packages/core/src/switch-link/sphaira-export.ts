// Exporting over USB: the console sends files to the host.

import { _, fmt } from '../i18n.js';
import { fromUtf8 } from '../xiaomi/digest.js';
import { crc32c } from './crc32c.js';
import { SphairaError } from './errors.js';
import {
    CMD_EXPORT,
    CMD_QUIT,
    MAX_BLOCK,
    RESULT_ERROR,
    RESULT_FLAG_SKIP,
    RESULT_OK,
    fromHalves,
    readHeader,
    sendResult,
} from './sphaira-packet.js';
import type { SphairaLink, SphairaProgress } from './sphaira-packet.js';

const TITLE_KEY = /\[([0-9A-Fa-f]{16})\]\s*\[v(\d+)\]/;
/** A path is far shorter; a longer one is a broken peer. */
const MAX_NAME = 4096;

/** The title id and the version in a file name such as `Game [0100…][v65536].nsp`. */
export function parseTitleKey(name: string): { readonly id: string; readonly version: number } | undefined {
    const match = TITLE_KEY.exec(name);
    return match === null ? undefined : { id: (match[1] as string).toUpperCase(), version: Number(match[2]) };
}

/** Titles the host already has, by title id and highest version. */
export class TitleLibrary {
    private readonly versions = new Map<string, number>();

    /** Whether the name carries a title key and so was counted. */
    add(name: string): boolean {
        const key = parseTitleKey(name);
        if (key === undefined) return false;
        if (key.version > (this.versions.get(key.id) ?? -1)) this.versions.set(key.id, key.version);
        return true;
    }

    has(name: string): boolean {
        const key = parseTitleKey(name);
        return key !== undefined && (this.versions.get(key.id) ?? -1) >= key.version;
    }
}

/**
 * The folders and the file name of an exported file, below the export folder.
 *
 * The name comes from the console and must not lead out of the folder. Sphaira
 * sends its dump path, which starts with a slash; like upstream usb_export.py
 * the name is taken as relative.
 */
export function exportSegments(name: string): string[] {
    const segments = name.split('/').filter((segment) => segment !== '' && segment !== '.');
    if (segments.length === 0 || segments.includes('..') || /[\0\\]/.test(name)) {
        throw new SphairaError(fmt(_('refusing the export name {name}'), { name: JSON.stringify(name) }));
    }
    return segments;
}

/** A file that is being received. */
export interface IncomingFile {
    write(offset: number, block: Uint8Array): void;
    /** Closes the file and gives it its real name, or answers `false` when bytes are missing. */
    finish(expected: number): boolean;
    /** Closes the file and leaves it unfinished. */
    abandon(): void;
}

/** Opens the place an exported file goes to; throws `SphairaError` for a name it refuses. */
export type ExportSink = (name: string) => IncomingFile;

export interface ExportReport {
    readonly received: string[];
    readonly skipped: string[];
    readonly incomplete: string[];
    readonly refused: string[];
}

export async function serveExport(
    link: SphairaLink,
    sink: ExportSink,
    library?: TitleLibrary,
    progress: SphairaProgress = () => undefined,
): Promise<ExportReport> {
    const report: ExportReport = { received: [], skipped: [], incomplete: [], refused: [] };
    for (;;) {
        const [command, nameLength, sizeLow, sizeHigh] = await readHeader(link);
        if (command === CMD_QUIT) {
            await sendResult(link, RESULT_OK);
            return report;
        }
        if (command !== CMD_EXPORT) {
            await sendResult(link, RESULT_ERROR);
            throw new SphairaError(fmt(_('unknown command {command} from the console'), { command }));
        }
        if (nameLength > MAX_NAME) {
            await sendResult(link, RESULT_ERROR);
            throw new SphairaError(
                fmt(_('the console announced a file name of {length} bytes'), { length: nameLength }),
            );
        }
        await sendResult(link, RESULT_OK);
        const name = fromUtf8(await link.read(nameLength));
        if (library?.has(name) === true) {
            await sendResult(link, RESULT_OK, RESULT_FLAG_SKIP);
            report.skipped.push(name);
            continue;
        }
        let file: IncomingFile;
        try {
            file = sink(name);
        } catch (error) {
            if (!(error instanceof SphairaError)) throw error;
            await sendResult(link, RESULT_ERROR);
            // Sphaira answers an error by offering the same file again, forever.
            if (report.refused.includes(name)) throw error;
            report.refused.push(name);
            continue;
        }
        if (await receiveFile(link, file, name, fromHalves(sizeHigh, sizeLow), progress)) {
            report.received.push(name);
            library?.add(name);
        } else {
            report.incomplete.push(name);
        }
    }
}

async function receiveFile(
    link: SphairaLink,
    file: IncomingFile,
    name: string,
    expected: number,
    progress: SphairaProgress,
): Promise<boolean> {
    let ended = false;
    try {
        await sendResult(link, RESULT_OK);
        for (;;) {
            const [high, low, length, checksum] = await readHeader(link);
            await sendResult(link, RESULT_OK);
            const offset = fromHalves(high, low);
            if (offset === 0 && length === 0) break;
            if (length > MAX_BLOCK) {
                throw new SphairaError(fmt(_('the console announced {length} bytes at once'), { length }));
            }
            const block = await link.read(length);
            if (crc32c(block) !== checksum) {
                await sendResult(link, RESULT_ERROR);
                continue;
            }
            file.write(offset, block);
            await sendResult(link, RESULT_OK);
            progress(name, offset + block.length, expected);
        }
        ended = true;
        return file.finish(expected);
    } finally {
        if (!ended) file.abandon();
    }
}
