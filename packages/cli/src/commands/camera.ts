// The camera command: list the webcams or grab one frame as a PNG.
//
// The V4L2 capture is machine access and lives in @phone-bench/host; the
// frame conversion is pure and lives in @phone-bench/core.

import { _, fmt, parseCameraSize } from '@phone-bench/core';
import { capture, listCameras } from '@phone-bench/host';

import { command, jsonOption } from '../command.js';
import { EXIT } from '../exit.js';

export const cameraCommands = [
    command({
        name: 'camera',
        describe: _('list the webcams and grab a frame as a PNG'),
        options: {
            list: { type: 'boolean', default: false, describe: _('only list the cameras') },
            device: {
                type: 'string',
                default: '/dev/video1',
                describe: _('camera device (default: /dev/video1)'),
            },
            size: {
                type: 'string',
                default: '640x480',
                describe: _('frame size WIDTHxHEIGHT (default: 640x480)'),
            },
            output: {
                type: 'string',
                default: 'camera.png',
                describe: _('PNG file to write (default: camera.png)'),
            },
            json: jsonOption(),
        },
        run: (args) => {
            if (args.list) {
                const cameras = listCameras();
                if (args.json) {
                    console.log(JSON.stringify(cameras, null, 2));
                } else {
                    for (const camera of cameras) console.log(`${camera.device}\t${camera.name}`);
                }
                return EXIT.ok;
            }
            const [width, height] = parseCameraSize(args.size);
            const record = capture({ device: args.device, width, height, output: args.output });
            if (args.json) {
                console.log(JSON.stringify(record, null, 2));
            } else {
                console.log(
                    fmt(_('{width}x{height} from {device} written to {path} ({bytes} bytes).'), {
                        width: record.width,
                        height: record.height,
                        device: record.device,
                        path: record.path,
                        bytes: record.bytes,
                    }),
                );
            }
            return EXIT.ok;
        },
    }),
];
