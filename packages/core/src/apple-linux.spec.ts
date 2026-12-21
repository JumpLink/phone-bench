// The pure half of the Linux shell: the framebuffer and scanout parsing, the
// BGRX rows, the evdev key events and the marked session. The port of
// test_apple.py's ScreenshotTests, KeyTests and the parsing in
// LinuxShellTests.

import { describe, expect, it } from '@gjsify/unit';

import {
    bgrxRows,
    bootIdentity,
    inputEventEscape,
    linuxKeyCommand,
    parseFramebufferGeometry,
    parseShellSession,
    scanoutSource,
    screenshotPlan,
} from './apple-linux.js';
import { AppleDfuError } from './apple-dfu.js';
import { UsageError } from './errors.js';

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
    await describe('the framebuffer geometry', async () => {
        await it('reads the size and the depth from one answer', () => {
            expect(parseFramebufferGeometry('640,480\n32\n')).toStrictEqual({
                width: 640,
                height: 480,
                bitsPerPixel: 32,
            });
        });

        await it('refuses an answer without a size', () => {
            expect(raised(() => parseFramebufferGeometry('')) instanceof AppleDfuError).toStrictEqual(true);
            expect(raised(() => parseFramebufferGeometry('32\n')) instanceof AppleDfuError).toStrictEqual(
                true,
            );
        });
    });

    await describe('the BGRX rows', async () => {
        await it('turns memory-order BGRX into RGB', () => {
            // 2x2, B=10 G=20 R=30: every pixel is RGB (30, 20, 10).
            const raw = new Uint8Array([10, 20, 30, 255, 10, 20, 30, 255, 10, 20, 30, 255, 10, 20, 30, 255]);
            expect(bgrxRows(raw, 2, 2)).toStrictEqual([
                new Uint8Array([30, 20, 10, 30, 20, 10]),
                new Uint8Array([30, 20, 10, 30, 20, 10]),
            ]);
        });
    });

    await describe('the scanout region', async () => {
        await it('reads the simpledrm region and the probe path', () => {
            expect(scanoutSource('0f700000-0f957fff : simpledrm\nprobe=/tmp/i2c-probe\n')).toStrictEqual({
                start: 0x0f700000,
                size: 0x0f957fff - 0x0f700000 + 1,
                probe: '/tmp/i2c-probe',
            });
        });

        await it('is empty when the answer names nothing', () => {
            expect(scanoutSource('')).toStrictEqual(undefined);
            expect(scanoutSource('not a region\n')).toStrictEqual(undefined);
        });
    });

    await describe('the screenshot plan', async () => {
        const scanout = '0f700000-0f957fff : simpledrm\nprobe=/tmp/i2c-probe\n';

        await it('reads the scanout buffer when a drm driver owns the panel', () => {
            const plan = screenshotPlan('auto', 2, 2, scanout);
            expect(plan.used).toStrictEqual('scanout');
            expect(plan.command).toContain('/tmp/i2c-probe dump 0xf700000 0x10');
        });

        await it('falls back to the framebuffer', () => {
            expect(screenshotPlan('auto', 2, 2, '').used).toStrictEqual('fb');
            expect(screenshotPlan('auto', 2, 2, '').command).toContain('/dev/fb0');
            expect(screenshotPlan('fb', 2, 2, scanout).used).toStrictEqual('fb');
        });

        await it('refuses a forced scanout without a probe', () => {
            const error = raised(() => screenshotPlan('scanout', 2, 2, '0f700000-0f957fff : simpledrm\n'));
            expect(error instanceof AppleDfuError).toStrictEqual(true);
            expect(String(error)).toContain('i2c-probe');
        });
    });

    await describe('the evdev events', async () => {
        await it('writes a 16-byte input event as octal escapes', () => {
            const escaped = inputEventEscape(1, 116, 1);
            const raw = escaped
                .split('\\')
                .slice(1)
                .map((part) => Number.parseInt(part, 8));
            expect(raw).toStrictEqual([0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0x74, 0, 1, 0, 0, 0]);
        });

        await it('presses and releases the keys in order, without an exit', () => {
            const command = linuxKeyCommand(['volup', 'power'], 100);
            const volup = inputEventEscape(1, 115, 1);
            const power = inputEventEscape(1, 116, 1);
            expect(command.indexOf(volup)).toBeLessThan(command.indexOf(power));
            expect(command).toContain(inputEventEscape(1, 116, 0));
            expect(command.split('/proc/bus/input/devices)')[1]).not.toContain('exit');
            expect(command).toContain('busybox sleep 0.100');
        });

        await it('refuses an unknown key', () => {
            expect(raised(() => linuxKeyCommand(['menu'], 100)) instanceof UsageError).toStrictEqual(true);
        });
    });

    await describe('the marked shell session', async () => {
        const begin = '__phone_bench_begin_1234__';
        const end = '__phone_bench_end_1234__';

        await it('returns the output between the markers and the status', () => {
            const text = `echo ${begin}; echo hi; echo ${end}$?\necho hi\nhello from the phone\n${begin}\nhello from the phone\n${end}0\n`;
            expect(parseShellSession(text, begin, end)).toStrictEqual({
                output: 'hello from the phone\n',
                status: 0,
            });
        });

        await it('works without the shell echoing the line', () => {
            const text = `${begin}\nquiet output\n${end}1\n`;
            expect(parseShellSession(text, begin, end)).toStrictEqual({
                output: 'quiet output\n',
                status: 1,
            });
        });

        await it('has no output and no status when the marker is missing', () => {
            expect(parseShellSession('garbage', begin, end)).toStrictEqual({ output: '', status: null });
        });

        await it('turns CRLF into LF', () => {
            const text = `${begin}\r\nout\r\n${end}0\r\n`;
            expect(parseShellSession(text, begin, end)).toStrictEqual({ output: 'out\n', status: 0 });
        });
    });

    await describe('the boot identity', async () => {
        await it('is the first two non-empty lines', () => {
            expect(bootIdentity('old-id\n#16 old\nkexec=yes\n')).toStrictEqual(['old-id', '#16 old']);
            expect(bootIdentity('')).toStrictEqual(['', '']);
        });
    });
};
