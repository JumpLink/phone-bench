// The console's text protocols: hekate's bench control, Sphaira's bench channel
// and sys-botbase. The cases are those of test_bench_control.py,
// test_switch_bench.py and test_switch_remote.py.

import { describe, expect, it } from '@gjsify/unit';

import {
    EXPORT_WHAT,
    benchMac,
    benchRequestLine,
    greetingNonce,
    parseBenchKey,
    parseBenchReply,
} from './switch-link/bench-channel.js';
import { nyxCommand, nyxReplyLines, nyxStatus } from './switch-link/bench-control.js';
import type { NyxTransport } from './switch-link/bench-control.js';
import {
    ALLOWED_COMMANDS,
    MAX_HOLD_MS,
    MAX_TOUCH_POINTS,
    MAX_WAIT_MS,
    inputSteps,
    requireAllowedLine,
} from './switch-link/botbase.js';
import {
    BenchChannelError,
    BenchControlError,
    BenchReplyError,
    SwitchRemoteError,
} from './switch-link/errors.js';
import { decodeScreen, jpegSize } from './switch-link/screen.js';
import { concatBytes, hex, utf8 } from './xiaomi/digest.js';

async function caught(action: () => unknown): Promise<unknown> {
    try {
        await action();
    } catch (error) {
        return error;
    }
    return undefined;
}

/** What Nyx answers, as read from gui_benchctl.c. */
function fakeNyx(): { sent: string[]; transport: NyxTransport } {
    const sent: string[] = [];
    const answers: Record<string, string> = {
        PING: 'OK hekate v6.5.5\n',
        INFO: 'version v6.5.5\nbattery 100%\nOK\n',
        LIST: 'ENTRY - Atmosphere PKG3 emuMMC\nENTRY VIBEOS VibeOS\nOK\n',
        'BOOT VIBEOS': 'OK\n',
        'UMS SD': 'OK\n',
        'REBOOT RCM': 'OK\n',
        POWEROFF: 'OK\n',
    };
    return {
        sent,
        transport: async (line) => {
            sent.push(line);
            return nyxReplyLines(utf8(answers[line] ?? 'ERR unknown id\n'));
        },
    };
}

export default async () => {
    await describe("hekate's bench control", async () => {
        await it('collects the version, the battery and the entries', async () => {
            const { sent, transport } = fakeNyx();
            expect(await nyxStatus(transport)).toStrictEqual({
                hekate: 'hekate v6.5.5',
                info: ['version v6.5.5', 'battery 100%'],
                entries: [
                    { id: '-', title: 'Atmosphere PKG3 emuMMC' },
                    { id: 'VIBEOS', title: 'VibeOS' },
                ],
            });
            expect(sent).toStrictEqual(['PING', 'INFO', 'LIST']);
        });

        await it('turns the actions into the protocol lines', async () => {
            const { sent, transport } = fakeNyx();
            expect(await nyxCommand('boot', 'VIBEOS', transport)).toStrictEqual({
                action: 'boot',
                sent: true,
            });
            for (const action of ['ums', 'rcm', 'poweroff']) await nyxCommand(action, undefined, transport);
            expect(sent).toStrictEqual(['BOOT VIBEOS', 'UMS SD', 'REBOOT RCM', 'POWEROFF']);
        });

        await it('reports a refusal and an empty reply', async () => {
            const refused = await caught(() => nyxCommand('boot', 'NOPE', fakeNyx().transport));
            expect(refused instanceof BenchControlError).toBe(true);
            expect((refused as Error).message).toBe('unknown id');
            expect((await caught(() => nyxStatus(async () => ['']))) instanceof BenchControlError).toBe(true);
        });

        await it('sends no bad id and no unknown action', async () => {
            const { sent, transport } = fakeNyx();
            for (const id of [undefined, '', 'TOOLONGID', 'a b', 'x\nPOWEROFF', 'VIBEOS\n']) {
                expect(
                    (await caught(() => nyxCommand('boot', id, transport))) instanceof BenchControlError,
                ).toBe(true);
            }
            for (const action of ['format', 'toString']) {
                expect(
                    (await caught(() => nyxCommand(action, undefined, transport))) instanceof
                        BenchControlError,
                ).toBe(true);
            }
            expect(sent).toStrictEqual([]);
        });

        await it('ends a reply at its OK or ERR line, whatever follows it', async () => {
            const stray = Uint8Array.of(0x00, 0xff, 0x0a, 0x4f, 0x4b, 0x0a);
            expect(nyxReplyLines(concatBytes(utf8('version 1\r\nOK\n'), stray))).toStrictEqual([
                'version 1',
                'OK',
            ]);
            expect(nyxReplyLines(utf8('ENTRY OK OKAY\nERR sd\n'))).toStrictEqual(['ENTRY OK OKAY', 'ERR sd']);
            expect(nyxReplyLines(utf8('OK'))).toStrictEqual(['OK']);
        });
    });

    await describe("Sphaira's bench channel", async () => {
        const KEY = Uint8Array.from({ length: 32 }, (_value, i) => i);
        const NONCE = '0123456789abcdef'.repeat(2);

        await it('signs the nonce as Python does', async () => {
            expect(benchMac(KEY, NONCE)).toBe(
                '66fc66f2575a06af5f464345a49885beccb7cf1f922c7d126d3fe36c31683e0c',
            );
            expect(greetingNonce(`SPHAIRA-BENCH 1 ${NONCE}`)).toBe(NONCE);
            for (const line of ['HELLO', 'SPHAIRA-BENCH 1 ABC', `SPHAIRA-BENCH 2 ${NONCE}`]) {
                expect(greetingNonce(line)).toBe(undefined);
            }
        });

        await it('reads a key of 64 hex characters and nothing else', async () => {
            expect(hex(parseBenchKey(`${hex(KEY)}\n`) as Uint8Array)).toBe(hex(KEY));
            expect(parseBenchKey('short\n')).toBe(undefined);
            expect(parseBenchKey(`${hex(KEY)}00`)).toBe(undefined);
        });

        await it('builds only the allowed lines', async () => {
            expect(benchRequestLine('EXPORT', '0100ABCDEF010000', 'patch')).toBe(
                'EXPORT 0100abcdef010000 patch',
            );
            expect(benchRequestLine('REBOOT', 'payload')).toBe('REBOOT payload');
            expect(benchRequestLine('MTP', 'off')).toBe('MTP off');
            expect(benchRequestLine('INSTALL', 'usb')).toBe('INSTALL usb');
            for (const what of EXPORT_WHAT) benchRequestLine('EXPORT', '0100000000010000', what);
            const bad: [string, ...string[]][] = [
                ['EXPORT', 'xyz', 'all'],
                ['EXPORT', '0100000000010000', 'everything'],
                ['EXPORT', '0100000000010000'],
                // Python's `$` let this one through, which put a second line on the wire.
                ['EXPORT', '0100000000010000\n', 'all'],
                ['PEEK'],
                ['toString'],
                ['REBOOT', 'recovery'],
                ['REBOOT'],
                ['MTP', 'maybe'],
                ['INSTALL', 'sd'],
                ['PING', 'extra'],
                ['PING; QUIT'],
            ];
            for (const [command, ...args] of bad) {
                const error = await caught(() => benchRequestLine(command, ...args));
                expect(error instanceof BenchChannelError).toBe(true);
            }
        });

        await it('reads answers and tells a refusal from a malformed line', async () => {
            expect(parseBenchReply('PING', 'OK {"bench":1}')).toStrictEqual({ bench: 1 });
            expect(parseBenchReply('PING', 'OK')).toStrictEqual({});
            const refused = (await caught(() =>
                parseBenchReply('EXPORT', 'ERR {"error":"busy","result":5}'),
            )) as BenchReplyError;
            expect(refused instanceof BenchReplyError).toBe(true);
            expect([refused.error, refused.result]).toStrictEqual(['busy', 5]);
            for (const line of ['WAT {}', 'OK nonsense', 'OK [1]', 'OK null', '']) {
                const error = (await caught(() => parseBenchReply('PING', line))) as Error;
                expect(error instanceof BenchReplyError).toBe(false);
                expect(error.message).toMatch(/malformed/);
            }
        });
    });

    await describe('the sys-botbase input', async () => {
        await it('sends one command per button, with the waits on the host', async () => {
            expect(
                inputSteps({ click: ['ddown', 'DU', 'dleft', 'DRIGHT', 'a'], wait_ms: 200 }),
            ).toStrictEqual([
                'click DDOWN',
                200,
                'click DUP',
                200,
                'click DLEFT',
                200,
                'click DRIGHT',
                200,
                'click A',
            ]);
            expect(inputSteps({ click: ['X', 'B'] })).toStrictEqual(['click X', 'click B']);
        });

        await it('builds sequences, touches, holds and the detach', async () => {
            const sequence = [
                { press: 'ZL' },
                { wait_ms: 100 },
                { button: 'DD' },
                { release: 'zl' },
                { stick: 'left', x: -32768, y: 32767 },
                { stick: 'RIGHT', x: 0, y: 0 },
            ];
            expect(inputSteps({ sequence })).toStrictEqual([
                'press ZL',
                100,
                'click DDOWN',
                'release ZL',
                'setStick LEFT -32768 32767',
                'setStick RIGHT 0 0',
            ]);
            expect(
                inputSteps({
                    touch: [
                        [0, 0],
                        [1280, 720],
                    ],
                }),
            ).toStrictEqual(['touch 0 0 1280 720']);
            expect(inputSteps({ hold: { x: 10, y: 20, ms: 15 } })).toStrictEqual(['touchHold 10 20 15']);
            expect(inputSteps({ detach: true, click: null })).toStrictEqual(['detachController']);
        });

        await it('refuses wrong names, ranges and combinations', async () => {
            const bad: Record<string, unknown>[] = [
                { click: ['peek'] },
                { click: ['A\r\npoke'] },
                { click: ['constructor'] },
                { click: [] },
                { click: ['A'], wait_ms: -1 },
                { click: ['A'], wait_ms: MAX_WAIT_MS + 1 },
                { click: ['A', 'B', 'X'], wait_ms: MAX_WAIT_MS / 2 + 1 },
                { sequence: [{ button: 'A', press: 'B' }] },
                { sequence: [{ stick: 'UP', x: 0, y: 0 }] },
                { sequence: [{ stick: 'LEFT', x: 0x8000, y: 0 }] },
                { sequence: [{ stick: 'LEFT', x: -0x8001, y: 0 }] },
                { sequence: ['A'] },
                { sequence: [{ wait_ms: true }] },
                { sequence: [{ wait_ms: 1.5 }] },
                { touch: [[1281, 0]] },
                { touch: [[0, 721]] },
                { touch: [[-1, 0]] },
                { touch: [[1, 2, 3]] },
                { touch: Array.from({ length: MAX_TOUCH_POINTS + 1 }, () => [0, 0]) },
                { hold: { x: 1, y: 1, ms: 14 } },
                { hold: { x: 1, y: 1, ms: MAX_HOLD_MS + 1 } },
                { hold: { x: '1', y: 1, ms: 100 } },
                { hold: { x: 1, y: 1 } },
                {},
                { click: ['A'], touch: [[1, 1]] },
                { sequence: [{ button: 'A' }], wait_ms: 5 },
                { detach: 'yes' },
            ];
            for (const args of bad) {
                expect((await caught(() => inputSteps(args))) instanceof SwitchRemoteError).toBe(true);
            }
        });

        await it('lets nothing but the allowlist through', async () => {
            for (const line of [
                'peek 0x1 4',
                'poke 0x1 00',
                'peekAbsolute 0 4',
                'pokeMain 0 00',
                'pointerPeek 4 0x10',
                'freeze 0x1 00',
                'unFreeze 0x1',
                'freezeClear',
                'configure mainLoopSleepTime 50',
                'key 4',
                'keyMod 1',
                'getTitleID; peek 0 1',
                'pixelPeek\r\npeek 0 1',
                // Python's `$` let a trailing newline through.
                'click A\n',
                'game name',
                'screenOff',
                '',
            ]) {
                expect((await caught(() => requireAllowedLine(line))) instanceof SwitchRemoteError).toBe(
                    true,
                );
            }
            for (const word of ALLOWED_COMMANDS) {
                requireAllowedLine(word);
                expect(/poke|freeze|pointer|configure|^key|^peek|clickseq/i.test(word)).toBe(false);
            }
            expect([...ALLOWED_COMMANDS].filter((word) => /peek/i.test(word))).toStrictEqual(['pixelPeek']);
        });
    });

    await describe('the screenshot', async () => {
        // Start of image, a frame header for 1280x720 with one component, end of image.
        const image = 'ffd8ffc0000b0802d0050001011100ffd9';

        await it('is cut at the end of the picture and measured', async () => {
            const data = decodeScreen(`${image.toUpperCase()}0000`);
            expect(hex(data)).toBe(image);
            expect(jpegSize(data)).toStrictEqual({ width: 1280, height: 720 });
            expect(jpegSize(Uint8Array.of(0xff, 0xd8, 0x00, 0x00, 0x00, 0x00))).toBe(undefined);
        });

        await it('says clearly that the console refused it', async () => {
            for (const text of ['', 'ZZ', '00112233', 'FFD8FFC0', 'capssc, 1204: 0x668ce', image.slice(1)]) {
                const error = (await caught(() => decodeScreen(text))) as Error;
                expect(error instanceof SwitchRemoteError).toBe(true);
                expect(error.message).toMatch(/screen capture failed on the console/);
            }
        });
    });
};
