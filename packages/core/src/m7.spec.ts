// The pure half of the HTC One M7, ported from tools/phone-bench/test_m7.py.

import { describe, expect, it } from '@gjsify/unit';

import { sha256Hex } from './apple-dfu.js';
import {
    LIST_PSTORE,
    crashLines,
    extractOutput,
    hasEnded,
    m7UsbState,
    panicLine,
    parsePstoreListing,
    readBootImage,
    requireSha256,
    wrapCommand,
} from './m7/index.js';
import type { UsbLabels } from './m7/index.js';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const device = (
    name: string,
    vendorId: number,
    productId: number,
    manufacturer = '',
    product = '',
): UsbLabels => ({ name, vendorId, productId, manufacturer, product });

function bootImage(cmdline: string): Uint8Array {
    const image = new Uint8Array(2054);
    image.set(utf8('ANDROID!'));
    new DataView(image.buffer).setUint32(36, 2048, true);
    image.set(utf8(cmdline), 64);
    image.set(utf8('kernel'), 2048);
    return image;
}

export default async () => {
    await describe('the USB state of the M7', async () => {
        await it('is linux for our gadget and not for the Tegra one', async () => {
            // The Switch's L4T gadget sits on the same host with its own ttyACM.
            const state = m7UsbState(
                [
                    device('1-2', 0x0955, 0x7020, 'NVIDIA', 'Linux for Tegra'),
                    device(
                        '1-7',
                        0x0525,
                        0xa4a7,
                        'Linux 7.1.0-g6ad6831b3b50 with ci_hdrc_msm',
                        'Gadget Serial v2.4',
                    ),
                ],
                ({ name }) => (name === '1-7' ? '/dev/ttyACM1' : '/dev/ttyACM0'),
            );
            expect(state).toStrictEqual({
                state: 'linux',
                usb: '1-7',
                kernel: 'Linux 7.1.0-g6ad6831b3b50',
                tty: '/dev/ttyACM1',
            });
        });

        await it('ignores the serial gadget of another device', async () => {
            const other = device('1-3', 0x0525, 0xa4a7, 'Linux 6.1 with dwc3', 'Gadget Serial v2.4');
            expect(m7UsbState([other], () => '/dev/ttyACM0').state).toBe('absent');
        });

        await it('prefers fastboot to a QDL loader nobody can attribute', async () => {
            const qdl = device('1-4', 0x05c6, 0x9008);
            const hboot = device('1-5', 0x0bb4, 0x0ff0, 'HTC', 'Android 1.0');
            expect(m7UsbState([qdl], () => null).state).toBe('qdl');
            expect(m7UsbState([qdl, hboot], () => null).state).toBe('fastboot');
            expect(m7UsbState([hboot, qdl], () => null).state).toBe('fastboot');
        });
    });

    await describe('the console of the M7', async () => {
        const nonce = '1a2b3c4d';

        await it('finds its markers behind the echo of ash and bash', async () => {
            const line = wrapCommand('cat /proc/1/comm', nonce);
            // The echoed command line must not contain an unbroken marker.
            expect(line.includes(`M7B_${nonce}`) || line.includes(`M7E_${nonce}`)).toBe(false);
            expect(line.split('\n').length).toBe(2);
            const raw = utf8(
                `\x1b[?2004hroot@debuerreotype:~# ${line.replace('\n', '\r\n')}` +
                    '\x1b[?2004l\r\rM7B_1a2b3c4d\r\nsystemd\r\nM7E_1a2b3c4d rc=0\r\n' +
                    '\x1b[?2004hroot@debuerreotype:~# ',
            );
            expect(extractOutput(raw, nonce)).toStrictEqual({ output: 'systemd\n', rc: 0 });
        });

        await it('gives an unfinished command no exit code', async () => {
            const raw = utf8('/ # \x1b[6nM7B_ffff0000\r\npartial\r\n');
            expect(extractOutput(raw, 'ffff0000')).toStrictEqual({ output: 'partial\n', rc: null });
            expect(extractOutput(utf8('nothing'), nonce)).toStrictEqual({ output: '', rc: null });
        });

        await it('waits for the whole exit code', async () => {
            // The stream may break inside "127".
            const part = utf8(`M7B_${nonce}\r\nM7E_${nonce} rc=1`);
            expect([hasEnded(part, nonce), extractOutput(part, nonce).rc]).toStrictEqual([false, null]);
            const whole = utf8(`M7B_${nonce}\r\nM7E_${nonce} rc=127\r\n`);
            expect([hasEnded(whole, nonce), extractOutput(whole, nonce).rc]).toStrictEqual([true, 127]);
        });

        await it('finds the end behind an output without a line break', async () => {
            const raw = utf8(`M7B_${nonce}\r\nxM7E_${nonce} rc=0\r\n`);
            expect(extractOutput(raw, nonce)).toStrictEqual({ output: 'x', rc: 0 });
        });
    });

    await describe('the crash that restarts the M7', async () => {
        const crash = crashLines('crash').map(([line]) => line);

        await it('cannot be held back by a hanging sync', async () => {
            // sync blocked on a hung network root and the crash never ran.
            expect(crash.at(-1)).toBe('echo c > /proc/sysrq-trigger\n');
            for (const line of crash.filter((entry) => entry.includes('sync'))) {
                expect(line.trimEnd().endsWith('&')).toBe(true);
            }
        });

        await it('sets the bootloader reason first, and only when asked', async () => {
            // The panic restart skips the reboot notifiers, so HBOOT reads the
            // reason written here and stops in fastboot.
            const [first, ...rest] = crashLines('bootloader').map(([line]) => line);
            expect(first).toBe('busybox devmem 0x2A03FF00 32 0x77665500\n');
            expect(rest).toStrictEqual(crash);
            expect(crash.some((line) => line.includes('devmem'))).toBe(false);
        });
    });

    await describe('the pstore listing', async () => {
        await it('uses the shell line of the Python prototype', async () => {
            expect(sha256Hex(utf8(LIST_PSTORE))).toBe(
                'fe44e2f44eead5555e1c43b8f8deb056a47fdf3b60a87fd8846372c758e29b29',
            );
        });

        await it("reads systemd's archive after the handover, and plain names only", async () => {
            const archive = '/var/lib/systemd/pstore';
            const names = ['dmesg-ramoops-1', 'console-ramoops-0', '../x', '..', 'a b'];
            const output = `M7_PSTORE_DIR=${archive}\n${names.map((name) => `${archive}/${name}\n`).join('')}`;
            expect(parsePstoreListing(output)).toStrictEqual({
                source: archive,
                names: ['console-ramoops-0', 'dmesg-ramoops-1'],
            });
        });

        await it('refuses an unexpected source', async () => {
            expect(() => parsePstoreListing('M7_PSTORE_DIR=/etc\n/etc/shadow\n')).toThrow();
            expect(() => parsePstoreListing('')).toThrow();
        });

        await it('finds the panic line', async () => {
            const record = utf8(
                '<0>[  244.1] Kernel panic - not syncing: hung_task: blocked tasks\nCPU: 0\n',
            );
            expect(panicLine(record)).toBe('Kernel panic - not syncing: hung_task: blocked tasks');
            expect(panicLine(utf8('fine'))).toBe(null);
        });
    });

    await describe('a boot image for HBOOT', async () => {
        await it('passes with the proven command line', async () => {
            const cmdline =
                'console=tty0 console=ttyGS0 root=/dev/ram0 rw init=/init loglevel=7 ' +
                'ignore_loglevel panic=5 oops=panic softlockup_panic=1 hung_task_panic=1 nr_cpus=1';
            const record = readBootImage(bootImage(cmdline));
            expect([record.cmdline_bytes, record.cmdline, record.page_size]).toStrictEqual([
                149,
                cmdline,
                2048,
            ]);
        });

        await it('is refused with a command line HBOOT cannot take', async () => {
            // 218 bytes: HBOOT answered "Active cmdline overflow! (1079 Bytes)".
            expect(() => readBootImage(bootImage('x'.repeat(218)))).toThrow(/218 bytes/);
            expect(readBootImage(bootImage('x'.repeat(160))).cmdline_bytes).toBe(160);
        });

        await it('is refused when it is something else or cut short', async () => {
            const elf = new Uint8Array(4100);
            elf.set(utf8('\x7fELF'));
            expect(() => readBootImage(elf)).toThrow(/not an Android boot image/);
            expect(() => readBootImage(bootImage('x').subarray(0, 100))).toThrow();
        });

        await it('must be the one its SHA-256 names', async () => {
            const digest = 'ab'.repeat(32);
            requireSha256(digest, ` ${digest.toUpperCase()}\n`);
            expect(() => requireSha256(digest, '0'.repeat(64))).toThrow();
            expect(() => requireSha256(digest, 'abc')).toThrow(/64 hexadecimal/);
        });
    });
};
