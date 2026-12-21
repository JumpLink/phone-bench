// The pure half of the bench webcam: the frame conversion and the size parser.
//
// The capture itself is V4L2 ioctls, which GJS has no way to call, so the
// machine half lives in @phone-bench/host and hands the raw frame in here.
// This is where the bytes are turned into RGB rows, one row at a time.

import { _, fmt } from './i18n.js';
import { BenchError } from './errors.js';

/** A camera operation failed; the message is meant for the user. */
export class CameraError extends BenchError {}

/** The four-character code of a pixel format, as a little-endian number. */
export function fourcc(code: string): number {
    const bytes = new TextEncoder().encode(code);
    return (
        ((bytes[0] ?? 0) | ((bytes[1] ?? 0) << 8) | ((bytes[2] ?? 0) << 16) | ((bytes[3] ?? 0) << 24)) >>> 0
    );
}

/** YUYV 4:2:2, the format most webcams give. */
export const V4L2_PIX_FMT_YUYV = fourcc('YUYV');

/** Packed RGB24. */
export const V4L2_PIX_FMT_RGB24 = fourcc('RGB3');

/** The offset of limited-range luma. */
const YUV_OFFSET = 16;

/** Clamps to one byte. */
function clamp(value: number): number {
    return value < 0 ? 0 : value > 255 ? 255 : value;
}

/**
 * Turns YUYV 4:2:2 (Y0 U Y1 V per pixel pair) into RGB rows.
 *
 * The conversion is BT.601 limited range in integer arithmetic, the same
 * formula the Python bench uses: the chroma is shared by a pair of pixels
 * and every luma goes through the same coefficients.
 */
export function* yuyvRows(
    raw: Uint8Array,
    width: number,
    height: number,
    stride?: number,
): Generator<Uint8Array> {
    const rowStride = stride !== undefined && stride !== 0 ? stride : width * 2;
    for (let y = 0; y < height; y++) {
        const row = raw.subarray(y * rowStride, y * rowStride + width * 2);
        const out = new Uint8Array(width * 3);
        for (let x = 0; x < width; x += 2) {
            const y0 = row[x * 2] as number;
            const u = (row[x * 2 + 1] as number) - 128;
            const y1 = row[x * 2 + 2] as number;
            const v = (row[x * 2 + 3] as number) - 128;
            for (const [i, luma] of [
                [0, y0],
                [1, y1],
            ] as const) {
                const c = Math.max(luma - YUV_OFFSET, 0) * 298;
                const base = (x + i) * 3;
                out[base] = clamp((c + 409 * v + 128) >> 8);
                out[base + 1] = clamp((c - 100 * u - 208 * v + 128) >> 8);
                out[base + 2] = clamp((c + 516 * u + 128) >> 8);
            }
        }
        yield out;
    }
}

/** Slices RGB24 rows out of a frame, honouring the driver's line padding. */
export function* rgb24Rows(
    raw: Uint8Array,
    width: number,
    height: number,
    stride?: number,
): Generator<Uint8Array> {
    const rowStride = stride !== undefined && stride !== 0 ? stride : width * 3;
    for (let y = 0; y < height; y++) {
        yield raw.subarray(y * rowStride, y * rowStride + width * 3);
    }
}

/**
 * Reads `WIDTHxHEIGHT`, case-insensitively.
 *
 * A size that is not two positive numbers is the user's mistake, so it is
 * reported as a camera error with the example, not as a parse error.
 */
export function parseCameraSize(size: string): [number, number] {
    const parts = size.toLowerCase().split('x');
    const width = Number(parts[0]);
    const height = Number(parts[1]);
    if (
        parts.length !== 2 ||
        !Number.isInteger(width) ||
        !Number.isInteger(height) ||
        width <= 0 ||
        height <= 0
    ) {
        throw new CameraError(fmt(_('the size must look like 640x480: {size}'), { size }));
    }
    return [width, height];
}
