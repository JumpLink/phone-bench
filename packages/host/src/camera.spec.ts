// The camera: the port of test_camera.py's device tests, plus the capture
// with a frame source seam (the real V4L2 read needs a camera).
//
// The conversion itself is core's and tested there; this file checks the
// device listing, the error of a camera that is not there, and that a frame
// becomes a PNG with the right header.

import { describe, expect, it } from '@gjsify/unit';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CameraError } from '@phone-bench/core';

import { PNG_MAGIC, capture, listCameras } from './camera.js';

/** A temp directory that is removed afterwards. */
async function withTemp(work: (dir: string) => Promise<void> | void): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'phone-bench-camera-'));
    try {
        await work(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

export default async () => {
    await describe('the cameras', async () => {
        await it('are listed from sysfs', async () => {
            await withTemp((root) => {
                mkdirSync(join(root, 'video0'));
                writeFileSync(join(root, 'video0', 'name'), 'Virtual Camera\n');
                mkdirSync(join(root, 'video9'));
                writeFileSync(join(root, 'video9', 'name'), 'Phone Cam\n');
                expect(listCameras(root)).toStrictEqual([
                    { device: '/dev/video0', name: 'Virtual Camera' },
                    { device: '/dev/video9', name: 'Phone Cam' },
                ]);
            });
        });

        await it('is an empty list when the kernel has no video nodes', () => {
            expect(listCameras('/nonexistent-video4linux')).toStrictEqual([]);
        });

        await it('reports a missing device as an error', () => {
            let raised: unknown;
            try {
                capture({ device: '/dev/video-does-not-exist', output: '/dev/null' });
            } catch (error) {
                raised = error;
            }
            expect(raised instanceof CameraError).toEqual(true);
            expect(String(raised)).toContain('cannot open the camera');
        });

        await it('writes a captured frame as a PNG', async () => {
            await withTemp((dir) => {
                const target = join(dir, 'frame.png');
                // 2x2 YUYV: one row pair of neutral chroma and two luma values.
                const frame = new Uint8Array([16, 128, 235, 128, 16, 128, 235, 128]);
                const record = capture({
                    device: '/dev/fake',
                    width: 2,
                    height: 2,
                    output: target,
                    frames: 1,
                    readFrame: () => ({ data: frame, format: 'yuyv', name: 'Fake Cam' }),
                });
                expect([record.device, record.name, record.width, record.height]).toStrictEqual([
                    '/dev/fake',
                    'Fake Cam',
                    2,
                    2,
                ]);
                const png = new Uint8Array(readFileSync(target));
                expect(png.subarray(0, 8)).toStrictEqual(PNG_MAGIC);
                const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
                expect([view.getUint32(16), view.getUint32(20), png[24], png[25]]).toStrictEqual([
                    2, 2, 8, 2,
                ]);
                // The scanlines decode back to the converted frame: black and
                // white, one filter byte per row.
                const length = view.getUint32(33);
                const raw = inflateSync(png.subarray(41, 41 + length));
                expect(new Uint8Array(raw)).toStrictEqual(
                    new Uint8Array([0, 0, 0, 0, 255, 255, 255, 0, 0, 0, 0, 255, 255, 255]),
                );
            });
        });
    });
};
