// The camera tools: what the bench can capture from, and one frame as a PNG.
//
// The capture is machine access (host); the frame conversion is pure (core).

import { capture, listCameras } from '@phone-bench/host';

import { schema } from '../tool.js';
import type { Tool } from '../tool.js';

/** An optional text argument; an empty one counts as missing. */
const text = (value: unknown): string | undefined =>
    value === undefined || value === null || value === '' ? undefined : String(value);

/** An optional number argument; an empty one counts as missing. */
const number = (value: unknown): number | undefined =>
    value === undefined || value === null || value === '' ? undefined : Number(value);

export const cameraTools: readonly Tool[] = [
    {
        name: 'camera_list',
        description: 'List the webcams the bench can capture from, with their device nodes.',
        inputSchema: schema(),
        readOnly: true,
        handler: () => ({ cameras: listCameras() }),
    },
    {
        name: 'camera_capture',
        description:
            'Grab one frame from a webcam and save it as a PNG on the host. The camera is how an agent sees a device whose screen cannot be read back.',
        inputSchema: schema(
            {
                device: { type: 'string', description: 'camera device (default /dev/video1)' },
                width: { type: 'integer', description: 'frame width (default 640)' },
                height: { type: 'integer', description: 'frame height (default 480)' },
                output: { type: 'string', description: 'PNG file to write (default camera.png)' },
            },
            [],
        ),
        readOnly: false,
        handler: (args) =>
            capture({
                device: text(args['device']),
                width: number(args['width']),
                height: number(args['height']),
                output: text(args['output']),
            }),
    },
];
