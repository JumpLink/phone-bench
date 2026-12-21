// The Android boot image HBOOT starts.

import { sha256Hex } from '../apple-dfu.js';
import { UsageError } from '../errors.js';
import { _, fmt } from '../i18n.js';
import { M7Error } from './errors.js';

/**
 * How long the image's command line may be.
 *
 * HBOOT refuses a kernel command line past 1024 bytes and adds ~861 of its
 * own, so an image with a longer one does not boot at all ("Active cmdline
 * overflow!").
 */
export const CMDLINE_BUDGET = 160;

const MAGIC = 'ANDROID!';
const CMDLINE_START = 64;
const CMDLINE_END = CMDLINE_START + 512;

/** What a boot image says about itself. */
export interface BootImageRecord {
    readonly bytes: number;
    readonly sha256: string;
    readonly header_version: number;
    readonly page_size: number;
    readonly cmdline_bytes: number;
    readonly cmdline: string;
}

/** Reads the Android boot header (v0) and checks what HBOOT will accept. */
export function readBootImage(data: Uint8Array): BootImageRecord {
    const ascii = (bytes: Uint8Array): string =>
        Array.from(bytes, (byte) => (byte < 0x80 ? String.fromCharCode(byte) : '�')).join('');
    if (data.length < CMDLINE_END || ascii(data.subarray(0, MAGIC.length)) !== MAGIC) {
        throw new M7Error(_('the file is not an Android boot image'));
    }
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const field = data.subarray(CMDLINE_START, CMDLINE_END);
    const end = field.indexOf(0);
    const cmdline = end < 0 ? field : field.subarray(0, end);
    if (cmdline.length > CMDLINE_BUDGET) {
        throw new M7Error(
            fmt(
                _(
                    'cmdline is {bytes} bytes; HBOOT adds ~861 of its own and refuses past 1024, so at most {budget} fit',
                ),
                { bytes: cmdline.length, budget: CMDLINE_BUDGET },
            ),
        );
    }
    return {
        bytes: data.length,
        sha256: sha256Hex(data),
        header_version: view.getUint32(40, true),
        page_size: view.getUint32(36, true),
        cmdline_bytes: cmdline.length,
        cmdline: ascii(cmdline),
    };
}

/** Refuses an image that is not the one the caller named by its SHA-256. */
export function requireSha256(actual: string, expected: string): void {
    const wanted = expected.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(wanted)) {
        throw new UsageError(_('expected SHA-256 must contain exactly 64 hexadecimal characters'));
    }
    if (actual !== wanted) {
        throw new M7Error(fmt(_('image SHA-256 is {actual}, not {wanted}'), { actual, wanted }));
    }
}
