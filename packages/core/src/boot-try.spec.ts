import { describe, expect, it } from '@gjsify/unit';

import {
    PHONE_MODELS,
    cleanKeptLog,
    isKeptLog,
    kernelLine,
    questionText,
    tryConfirmation,
    tryQuestion,
    tryResult,
    usbChange,
} from './index.js';
import type { SocketDevice, TryPlan } from './index.js';

const device = (place: string, more: Partial<SocketDevice> = {}): SocketDevice => ({
    vendorId: 0x18d1,
    productId: 0xd00d,
    product: 'Android',
    serial: 'FAKE00SERIAL1',
    place,
    ...more,
});

export default async () => {
    await describe('a try of a boot image, on paper', async () => {
        await it('reads the changes in the socket, without a serial', async () => {
            expect(usbChange(device('1-2/3'), device('1-2/3'), 1)).toBe(undefined);
            expect(usbChange(undefined, undefined, 1)).toBe(undefined);
            expect(usbChange(device('1-2/3'), undefined, 2)).toStrictEqual({ seconds: 2 });
            // It left and came back between two looks.
            expect(usbChange(device('1-2/3'), device('1-2/4'), 3)).toStrictEqual({
                seconds: 3,
                id: '18d1:d00d',
                product: 'Android',
            });
            const product = (text: string, serial: string): string | undefined =>
                usbChange(undefined, device('1-2/5', { product: text, serial }), 4, ['OTHER0002'])?.product;
            expect(product('Phone FAKE00SERIAL1', 'FAKE00SERIAL1')).toBe('Phone <removed>');
            expect(product('Phone OTHER0002\x1b', '')).toBe('Phone <removed>?');
            expect(product('postmarketOS', 'postmarketOS')).toBe('postmarketOS');
            expect(product('', '')).toBe(undefined);
        });

        await it('has one word for the result', async () => {
            const back = (seconds: number) => [{ seconds: 2 }, { seconds, id: '18d1:d00d' }];
            expect(tryResult('bootloader', back(8))).toBe('refused');
            expect(tryResult('bootloader', [])).toBe('refused');
            expect(tryResult('bootloader', back(40))).toBe('came back');
            expect(tryResult('bootloader', [{ seconds: 3, id: '18d1:d001' }, ...back(9)])).toBe('came back');
            expect(tryResult('android', back(30))).toBe('came back');
            expect(tryResult('crashed', back(5))).toBe('came back');
            expect(tryResult('system', back(5))).toBe('runs');
            expect(tryResult('nothing', [{ seconds: 2 }])).toBe('silent');
        });

        await it('takes what names the phone out of a kept log, and leaves the registers', async () => {
            const log = cleanKeptLog(
                [
                    'Linux version 7.1.0 (me@pc) #2',
                    'Command line: androidboot.serialno=abc12345 androidboot.cpuid=0xfeed1234 androidboot.hardware=qcom',
                    'androidboot.serialno = "zyx98765"',
                    'usb: serial abc12345, soc feed1234, zyx98765',
                    'x1 : 0000000000000040 x2 : ffffffc010a0b0c0',
                    'imei 351234567890123',
                    'KNOWN0001',
                ].join('\n'),
                ['KNOWN0001'],
            );
            for (const secret of ['abc12345', 'feed1234', 'zyx98765', '351234567890123', 'KNOWN0001']) {
                expect(log.includes(secret)).toBe(false);
            }
            for (const kept of ['androidboot.hardware=qcom', 'x1 : 0000000000000040', '#2']) {
                expect(log).toContain(kept);
            }
        });

        await it('takes only the logs of a kernel, and knows which one wrote them', async () => {
            const names = [
                'console-ramoops-0',
                'console-ramoops',
                'dmesg-ramoops-12',
                'pmsg-ramoops-0',
                '../x',
            ];
            expect(names.filter(isKeptLog)).toStrictEqual(names.slice(0, 3));
            expect(kernelLine('[ 0.0] Linux version 4.19.1 (a@b) #1\n[ 0.1] next')).toBe(
                'Linux version 4.19.1 (a@b) #1',
            );
            expect(kernelLine('nothing')).toBe(undefined);
            // A capture holds the cleaned line.
            const captured = cleanKeptLog('Linux version 4.19.1 (me@pc.example) #1');
            expect(kernelLine('Linux version 4.19.1 (me@pc.example) #1')).toBe(kernelLine(captured));
        });

        await it('asks one question that names the consequences', async () => {
            const model = PHONE_MODELS.find(({ codename }) => codename === 'fajita');
            const plan = {
                model,
                port: '1-2',
                image: '/somewhere/private/my.img',
                sha256: 'abcdef0123456789',
                capture: 'c1',
                findings: [
                    { kind: 'good', text: 'It fits.' },
                    { kind: 'look', text: 'The page size differs.' },
                ],
                backedUp: false,
            } as TryPlan;
            const text = questionText(tryQuestion(plan));
            for (const part of ['Start my.img', 'port 1-2', 'erase everything', 'no backup', 'page size']) {
                expect(text).toContain(part);
            }
            expect(text.includes('/somewhere')).toBe(false);
            expect(text.includes('It fits.')).toBe(false);
            expect(questionText(tryQuestion({ ...plan, backedUp: true })).includes('no backup')).toBe(false);
            expect(tryConfirmation(plan)).toBe('TRY abcdef0123 ON fajita AT 1-2');
        });
    });
};
