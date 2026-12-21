// The port of test_camera.py's YUYV, RGB24 and size tests: the conversion is
// pure, so it runs without a camera.

import { describe, expect, it } from '@gjsify/unit';

import {
    CameraError,
    V4L2_PIX_FMT_RGB24,
    V4L2_PIX_FMT_YUYV,
    fourcc,
    parseCameraSize,
    rgb24Rows,
    yuyvRows,
} from './webcam.js';

/** Joins the rows of a conversion. */
function convert(pixels: readonly number[], width: number, height: number, stride?: number): Uint8Array {
    const rows = [...yuyvRows(new Uint8Array(pixels), width, height, stride)];
    const out = new Uint8Array(rows.reduce((total, row) => total + row.length, 0));
    let at = 0;
    for (const row of rows) {
        out.set(row, at);
        at += row.length;
    }
    return out;
}

/** Runs a function and returns what it raised. */
function raised(run: () => unknown): unknown {
    try {
        run();
        return undefined;
    } catch (error) {
        return error;
    }
}

export default async () => {
    await describe('the YUYV conversion', async () => {
        await it('turns limited-range black and white into black and white', () => {
            // Y=16 is limited-range black, Y=235 with neutral chroma is white.
            expect(convert([16, 128, 16, 128], 2, 1)).toStrictEqual(new Uint8Array([0, 0, 0, 0, 0, 0]));
            expect(convert([235, 128, 235, 128], 2, 1)).toStrictEqual(
                new Uint8Array([255, 255, 255, 255, 255, 255]),
            );
        });

        await it('turns the classic BT.601 red into red', () => {
            // Y=81, U=90, V=240 for both pixels.
            expect(convert([81, 90, 81, 240], 2, 1)).toStrictEqual(new Uint8Array([255, 0, 0, 255, 0, 0]));
        });

        await it('respects a stride with padding', () => {
            // One row, two pixels, but the driver pads each line to 8 bytes.
            expect(convert([16, 128, 235, 128, 0, 0, 0, 0], 2, 1, 8)).toStrictEqual(
                new Uint8Array([0, 0, 0, 255, 255, 255]),
            );
        });

        await it('reads two rows', () => {
            expect(convert([16, 128, 16, 128, 235, 128, 235, 128], 2, 2)).toStrictEqual(
                new Uint8Array([0, 0, 0, 0, 0, 0, 255, 255, 255, 255, 255, 255]),
            );
        });
    });

    await describe('the RGB24 rows', async () => {
        await it('slices the rows with the stride', () => {
            const raw = new Uint8Array([1, 2, 3, 4, 5, 6, 9, 9, 7, 8, 9, 10, 11, 12, 9, 9]);
            expect([...rgb24Rows(raw, 2, 2, 8)]).toStrictEqual([
                new Uint8Array([1, 2, 3, 4, 5, 6]),
                new Uint8Array([7, 8, 9, 10, 11, 12]),
            ]);
        });
    });

    await describe('the size parser', async () => {
        await it('reads WIDTHxHEIGHT in either case', () => {
            expect(parseCameraSize('640x480')).toStrictEqual([640, 480]);
            expect(parseCameraSize('1920X1080')).toStrictEqual([1920, 1080]);
        });

        await it('refuses anything else', () => {
            for (const bad of ['640', 'axb', '0x480', '-1x480']) {
                expect(raised(() => parseCameraSize(bad)) instanceof CameraError).toStrictEqual(true);
            }
        });
    });

    await describe('the pixel formats', () => {
        it('are little-endian fourcc codes', () => {
            expect(V4L2_PIX_FMT_YUYV).toStrictEqual(fourcc('YUYV'));
            expect(V4L2_PIX_FMT_RGB24).toStrictEqual(fourcc('RGB3'));
        });
    });
};
