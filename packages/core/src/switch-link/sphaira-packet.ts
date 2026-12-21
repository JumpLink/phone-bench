// Sphaira's USB packets.
//
// Sphaira (https://github.com/NaGaa95/sphaira, GPL-3.0) is the homebrew menu
// the Switch runs under Atmosphère. With its USB install or export screen
// open, the console shows up as 057e:3000 and the host acts as the server. The
// wire format follows tools/usb_install.py and tools/usb_export.py of Sphaira
// 1.1.2: 24-byte packets of six little-endian words, which are the magic
// "SPH0", four arguments and the CRC32C of the first five.

import { _, fmt } from '../i18n.js';
import { crc32c } from './crc32c.js';
import { SphairaError } from './errors.js';

export const SPHAIRA_VENDOR_ID = 0x057e;
export const SPHAIRA_PRODUCT_ID = 0x3000;
export const SPHAIRA_INTERFACE = 0;

export const PACKET_SIZE = 24;
const MAGIC = 0x53504830;

export const CMD_QUIT = 0;
export const CMD_OPEN = 1;
export const CMD_EXPORT = 1;
export const RESULT_OK = 0;
export const RESULT_ERROR = 1;
export const RESULT_FLAG_SKIP = 1;

/** The console asks for blocks of a few MiB; a bigger request is a broken peer. */
export const MAX_BLOCK = 128 * 1024 * 1024;

/** The four arguments of a packet; what they mean depends on the step. */
export type PacketWords = readonly [number, number, number, number];

export function packPacket(arg2 = 0, arg3 = 0, arg4 = 0, arg5 = 0): Uint8Array {
    const data = new Uint8Array(PACKET_SIZE);
    const view = new DataView(data.buffer);
    for (const [index, word] of [MAGIC, arg2, arg3, arg4, arg5].entries()) {
        view.setUint32(index * 4, word, true);
    }
    view.setUint32(20, crc32c(data.subarray(0, 20)), true);
    return data;
}

export function unpackPacket(data: Uint8Array): PacketWords {
    if (data.length !== PACKET_SIZE) {
        throw new SphairaError(
            fmt(_('short packet: {got} of {size} bytes'), { got: data.length, size: PACKET_SIZE }),
        );
    }
    const view = new DataView(data.buffer, data.byteOffset, PACKET_SIZE);
    const word = (index: number): number => view.getUint32(index * 4, true);
    if (word(0) !== MAGIC) {
        throw new SphairaError(_("bad packet magic: is the console in Sphaira's USB screen?"));
    }
    if (word(5) !== crc32c(data.subarray(0, 20))) throw new SphairaError(_('packet CRC32C mismatch'));
    return [word(1), word(2), word(3), word(4)];
}

/** A 64-bit number from its two halves. Exact up to 2^53, far beyond any file here. */
export const fromHalves = (high: number, low: number): number => high * 0x100000000 + low;
/** The two halves of a 64-bit number. */
export const highHalf = (value: number): number => Math.floor(value / 0x100000000);
export const lowHalf = (value: number): number => value % 0x100000000;

/** The byte pipe to the console. */
export interface SphairaLink {
    /** Reads exactly `size` bytes. */
    read(size: number): Promise<Uint8Array>;
    /** Writes all of `data`. */
    write(data: Uint8Array): Promise<void>;
    close(): Promise<void>;
}

export const readHeader = async (link: SphairaLink): Promise<PacketWords> =>
    unpackPacket(await link.read(PACKET_SIZE));

export const sendResult = (link: SphairaLink, result: number, arg3 = 0, arg4 = 0): Promise<void> =>
    link.write(packPacket(result, arg3, arg4));

/** Told after every block: the file, the bytes so far, the bytes in total. */
export type SphairaProgress = (name: string, done: number, total: number) => void;
