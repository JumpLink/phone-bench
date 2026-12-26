import { describe, expect, it } from '@gjsify/unit';

import { bootloaderExtract, bootloaderRefusal, cleanBootloaderLogs, readBootloaderLogs } from './index.js';

const REFUSED = [
    'Booting Into Recovery Mode',
    'avb_slot_verify.c: ERROR: recovery: Error verifying vbmeta image: invalid vbmeta header',
    'LoadImageAndAuth failed: Load Error',
    'Launching fastboot',
].join('\r\n');

export default async () => {
    await describe('the log of a bootloader', async () => {
        await it('loses everything that names the phone, wherever it stands', async () => {
            const [clean = ''] = cleanBootloaderLogs(
                [
                    [
                        'Serial Number: ab12cd34',
                        'serialno = "zz98yy76"',
                        'CPU ID: 0x00c0ffee12',
                        'token: QUJD+1/x9 77f0e1',
                        'fastboot token VQEB1234567',
                        'Cmdline: quiet androidboot.serialno=ab12cd34 androidboot.cpuid=0xdeadbe01 androidboot.token=t0k3nval androidboot.dtbo_idx=3',
                        'again AB12CD34, c0ffee12, DEADBE01, t0k3nval, 77f0e1, VQEB1234567',
                        'a long line ends in the middle of ab12',
                        'cd34 and goes on',
                        `Cmdline: ${'quiet '.repeat(20)}androidboot.chipid=0x5e`,
                        'cret99 rest',
                        'and 5ecret99',
                        'the bench knows KNO',
                        'WN001',
                    ].join('\r\n'),
                ],
                ['KNOWN001'],
            );
            const flat = clean.toLowerCase().replace(/[\r\n]+/g, '');
            for (const secret of [
                'ab12cd34',
                'zz98yy76',
                'c0ffee12',
                'qujd',
                '77f0e1',
                'vqeb1234567',
                'deadbe01',
                't0k3nval',
                'known001',
                '5ecret99',
            ]) {
                expect(flat.includes(secret)).toBe(false);
            }
            for (const kept of ['Cmdline: quiet', 'androidboot.dtbo_idx=3', 'and goes on']) {
                expect(clean).toContain(kept);
            }
        });

        await it('loses a value in every log when one of them names it', async () => {
            expect(cleanBootloaderLogs(['cpuid=0xc0ffee12', 'soc C0FFEE12 up'])).toStrictEqual([
                'cpuid=<removed>',
                'soc <removed> up',
            ]);
            // More values than any phone has: no log is better than one that keeps some.
            const many = Array.from({ length: 1100 }, (_none, at) => `serialno=abc${100_000 + at}`);
            expect(() => cleanBootloaderLogs([many.join('\n')])).toThrow();
        });

        await it('keeps the lines that explain a start', async () => {
            const text = [REFUSED, 'console=ttyMSM0 msm_geni_serial.con_enabled=1 quiet'].join('\n');
            expect(cleanBootloaderLogs([text])).toStrictEqual([text]);
        });

        await it('says in one sentence why an image was refused', async () => {
            expect(bootloaderRefusal([{ start: 1, text: REFUSED }])).toStrictEqual([
                'In start 1 (0 is the newest) the bootloader refused the image for recovery: invalid vbmeta header.',
                ...REFUSED.split('\r\n').map((line) => `  ${line}`),
            ]);
            const bare = 'LoadImageAndAuth failed: Load Error\x1b[2J';
            expect(bootloaderRefusal([{ start: 0, text: bare }])).toStrictEqual([
                'In start 0 (0 is the newest) the bootloader refused an image: Load Error [2J.',
                '  LoadImageAndAuth failed: Load Error [2J',
            ]);
            expect(bootloaderRefusal([{ start: 3, text: REFUSED }], 2)).toStrictEqual([]);
        });

        await it('takes no error of an unlocked phone that started for a refusal', async () => {
            const text =
                'avb_slot_verify.c: ERROR: vbmeta: Error verifying vbmeta image: OK_NOT_SIGNED\nBooting Into Mission Mode';
            expect(bootloaderRefusal([{ start: 0, text }])).toStrictEqual([]);
            expect(bootloaderRefusal([{ start: 0, text: 'Launching fastboot' }])).toStrictEqual([]);
        });

        await it('shows how the newest start went, and nothing without a log', async () => {
            const text = 'Booting Into Recovery Mode\nOverlay total time: 27 ms\nCmdline: androidboot.a=1';
            expect(bootloaderExtract([{ start: 0, text }])).toStrictEqual([
                'At its newest start the bootloader started the recovery.',
                '  Overlay total time: 27 ms',
                '  Cmdline: androidboot.a=1',
            ]);
            expect(bootloaderExtract([])).toStrictEqual([]);
            const blank = { bytes: 4096, read: (_at: number, length: number) => new Uint8Array(length) };
            expect(readBootloaderLogs(blank)).toStrictEqual([]);
        });
    });
};
