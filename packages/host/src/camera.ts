// The bench webcam: list the capture devices and grab a frame as a PNG.
//
// The camera is part of the bench because it is how an agent sees a device
// whose screen cannot be read back (the iPhone framebuffer can, a Switch in
// RCM cannot).
//
// WHY FFMPEG AND NOT V4L2 IOCTLS. apple's camera.py drives V4L2 with ctypes
// ioctls. GJS cannot issue an ioctl: there is no ffi, and the node:fs
// polyfill has no ioctl either. ffmpeg is the V4L2 client here; it opens the
// device, negotiates the format and writes raw frames, and this module does
// what the Python does with them: the YUYV/RGB24 conversion in the core and
// the PNG encoder in this package. The observable result is the same PNG of
// the same frame, and the conversion is the same code.

import {
    closeSync,
    openSync,
    readFileSync,
    readdirSync,
    writeFileSync,
    existsSync,
    constants,
} from 'node:fs';
import { basename, join } from 'node:path';

import Gio from 'gi://Gio';

import { CameraError, _, fmt, rgb24Rows, yuyvRows } from '@phone-bench/core';

import { encodePng } from './png.js';

/** Where the kernel lists its video nodes. */
export const CAMERA_ROOT = '/sys/class/video4linux';

/** The camera the bench captures from by default. */
export const DEFAULT_DEVICE = '/dev/video1';

/** The default frame size. */
export const DEFAULT_WIDTH = 640;
export const DEFAULT_HEIGHT = 480;

/** How many frames are read so automatic exposure settles; the last is kept. */
export const DEFAULT_FRAMES = 5;

/** One frame as the capture gives it. */
export interface RawFrame {
    readonly data: Uint8Array;
    readonly format: 'yuyv' | 'rgb24';
    readonly stride?: number;
    readonly name?: string;
}

/** What a capture can be told. */
export interface CaptureOptions {
    readonly device?: string;
    readonly width?: number;
    readonly height?: number;
    readonly output?: string;
    readonly frames?: number;
    /** The frame source; the default is ffmpeg on the device. */
    readonly readFrame?: (request: {
        readonly device: string;
        readonly width: number;
        readonly height: number;
        readonly frames: number;
    }) => RawFrame;
}

/** A capture's answer. */
export interface CaptureRecord {
    readonly device: string;
    readonly name: string;
    readonly width: number;
    readonly height: number;
    readonly bytes: number;
    readonly path: string;
}

/** Lists the video nodes the kernel knows, with their device names. */
export function listCameras(root: string = CAMERA_ROOT): { device: string; name: string }[] {
    let names: string[];
    try {
        names = readdirSync(root)
            .filter((name) => name.startsWith('video'))
            .sort();
    } catch {
        return [];
    }
    return names.map((name) => {
        const nameFile = join(root, name, 'name');
        return {
            device: `/dev/${name}`,
            name: existsSync(nameFile) ? readFileSync(nameFile, 'utf8').trim() : '',
        };
    });
}

/**
 * Runs ffmpeg and returns its raw frames.
 *
 * The output is YUYV whatever the camera gives: ffmpeg converts, so the
 * conversion this module tests is the one that runs on every camera.
 */
function readWithFfmpeg(request: {
    device: string;
    width: number;
    height: number;
    frames: number;
}): RawFrame {
    // Opening the node first is the Python's own error for a camera that is
    // not there, and it is clearer than ffmpeg's.
    try {
        closeSync(openSync(request.device, constants.O_RDWR));
    } catch (error) {
        throw new CameraError(
            fmt(_('cannot open the camera {device}: {error}'), {
                device: request.device,
                error: (error as { message?: string }).message ?? String(error),
            }),
        );
    }

    const launcher = new Gio.SubprocessLauncher({
        flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
    });
    let process: Gio.Subprocess;
    try {
        process = launcher.spawnv([
            'ffmpeg',
            '-loglevel',
            'error',
            '-f',
            'video4linux2',
            '-video_size',
            `${request.width}x${request.height}`,
            '-i',
            request.device,
            '-frames:v',
            String(request.frames),
            '-f',
            'rawvideo',
            '-pix_fmt',
            'yuyv422',
            '-',
        ]);
    } catch (error) {
        throw new CameraError(
            fmt(_('cannot start ffmpeg for {device}: {error}'), {
                device: request.device,
                error: (error as { message?: string }).message ?? String(error),
            }),
        );
    }
    const [ok, out, err] = process.communicate(null, null);
    if (!ok) {
        const reason = new TextDecoder().decode((err as { get_data(): Uint8Array }).get_data()).trim();
        throw new CameraError(
            fmt(_('the camera {device} gave no frame: {error}'), {
                device: request.device,
                error: reason || 'ffmpeg failed',
            }),
        );
    }
    const data = (out as { get_data(): Uint8Array }).get_data();
    const frameSize = request.width * request.height * 2;
    if (data.length < frameSize * request.frames) {
        throw new CameraError(
            fmt(_('the camera {device} gave {got} of {want} bytes'), {
                device: request.device,
                got: data.length,
                want: frameSize * request.frames,
            }),
        );
    }
    // Only the last frame is kept: the earlier ones let the exposure settle.
    return { data: data.subarray(data.length - frameSize), format: 'yuyv' };
}

/**
 * Grabs one frame and writes it as a PNG.
 *
 * The record is the Python one: the device it read, the camera's name, the
 * frame size after negotiation, and where the PNG went.
 */
export function capture(options: CaptureOptions = {}): CaptureRecord {
    const device = options.device ?? DEFAULT_DEVICE;
    const width = options.width ?? DEFAULT_WIDTH;
    const height = options.height ?? DEFAULT_HEIGHT;
    const frames = Math.max(options.frames ?? DEFAULT_FRAMES, 1);
    const readFrame = options.readFrame ?? readWithFfmpeg;

    const frame = readFrame({ device, width, height, frames });
    const rows =
        frame.format === 'yuyv'
            ? yuyvRows(frame.data, width, height, frame.stride)
            : rgb24Rows(frame.data, width, height, frame.stride);
    const png = encodePng(width, height, rows);
    const target = options.output ?? 'camera.png';
    writeFileSync(target, png);
    return {
        device,
        name: frame.name ?? cameraName(device),
        width,
        height,
        bytes: png.length,
        path: target,
    };
}

/** The kernel's name for a video node, or the empty string. */
function cameraName(device: string): string {
    const nameFile = join(CAMERA_ROOT, basename(device), 'name');
    return existsSync(nameFile) ? readFileSync(nameFile, 'utf8').trim() : '';
}

/** The magic every PNG starts with. */
export const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
