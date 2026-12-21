// The CLI's tests.
//
// WHAT IS TESTED HERE. The parts that decide: the reading of the command
// line, the gate, the plans, the reports. The parts that talk to a device
// are not: they are the core's job, and the core tests them against a
// mock device.

import { describe, expect, it } from '@gjsify/unit';

import { parseOptions, UsageError } from './options.js';
import {
    bootPlan,
    describeDevice,
    exploitForDevice,
    isAppleDfu,
    kexecPlan,
    limera1nPlan,
    readIdentity,
    shatterPlan,
    usbId,
} from './commands.js';
import { runXiaomi } from './xiaomi.js';
import { deviceJson, formatDevice, formatFetches, formatPlan, formatSteps } from './report.js';

import { parseDfuSerial } from '@phone-bench/core';
import type { DfuDevice } from '@phone-bench/core';

/** A device that says what it is. */
function fakeDevice(serial: string, productId: number = 0x1227): DfuDevice {
    return {
        vendorId: 0x05ac,
        productId,
        serialNumber: serial,
        open: async () => {},
        close: async () => {},
        reset: async () => {},
        claimInterface: async () => {},
        releaseInterface: async () => {},
        clearHalt: async () => {},
        controlTransferIn: async () => ({ data: new DataView(new ArrayBuffer(0)), status: 'ok' as const }),
        controlTransferOut: async () => ({ bytesWritten: 0, status: 'ok' }),
    } as unknown as DfuDevice;
}

/** The serial of an iPhone 4 in SecureROM DFU mode. */
const IPHONE4_SERIAL =
    'CPID:8930 CPRV:11 CPRM:11 CPFM:11 SCEP:11 BDID:4 IBFL:unknown ' +
    'SRTG:[iBoot-574.4] ECID:0000010200131D6D';

export default async () => {
    await describe('the command line', async () => {
        await it('takes the command and the flags', async () => {
            const options = parseOptions(['apple-boot', '--exploit', '--stage', 'ibss']);
            expect(options.command).toEqual('apple-boot');
            expect(options.exploit).toEqual(true);
            expect(options.stage).toEqual('ibss');
        });

        await it('takes a flag before the command', async () => {
            const options = parseOptions(['--json', 'apple-status']);
            expect(options.command).toEqual('apple-status');
            expect(options.json).toEqual(true);
        });

        await it('does not mistake the value of a flag for the command', async () => {
            const options = parseOptions(['apple-boot', '--stage', 'payload']);
            expect(options.command).toEqual('apple-boot');
            expect(options.stage).toEqual('payload');
        });

        await it('refuses an unknown command', async () => {
            let refused = false;
            try {
                parseOptions(['apple-nonsense']);
            } catch (error) {
                refused = error instanceof UsageError;
            }
            expect(refused).toEqual(true);
        });

        await it('refuses an unknown stage', async () => {
            let refused = false;
            try {
                parseOptions(['apple-boot', '--stage', 'nonsense']);
            } catch (error) {
                refused = error instanceof UsageError;
            }
            expect(refused).toEqual(true);
        });

        await it('refuses a flag without a value', async () => {
            let refused = false;
            try {
                parseOptions(['apple-boot', '--stage']);
            } catch (error) {
                refused = error instanceof UsageError;
            }
            expect(refused).toEqual(true);
        });

        await it('defaults to the help', async () => {
            expect(parseOptions([]).command).toEqual('help');
        });

        await it('keeps the gate shut by default', async () => {
            expect(parseOptions(['apple-pwn']).exploit).toEqual(false);
        });
    });

    await describe('the device', async () => {
        await it('reads the identity out of the serial', async () => {
            const identity = readIdentity(fakeDevice(IPHONE4_SERIAL));
            expect(identity.cpid).toEqual('8930');
            expect(identity.ecid).toEqual('0000010200131D6D');
            expect(identity.identity.secureRom).toEqual(true);
        });

        await it('refuses a device that reports no chip id', async () => {
            let refused = false;
            try {
                readIdentity(fakeDevice('nothing useful'));
            } catch {
                refused = true;
            }
            expect(refused).toEqual(true);
        });

        await it('names the USB id', async () => {
            expect(usbId(fakeDevice(IPHONE4_SERIAL))).toEqual('05ac:1227');
        });

        await it('takes Apple\'s DFU and recovery modes only', async () => {
            expect(isAppleDfu(fakeDevice(IPHONE4_SERIAL, 0x1227))).toEqual(true);
            expect(isAppleDfu(fakeDevice(IPHONE4_SERIAL, 0x1281))).toEqual(true);
            expect(isAppleDfu(fakeDevice(IPHONE4_SERIAL, 0x1280))).toEqual(false);
        });

        await it('describes the device for a person', async () => {
            const report = describeDevice(readIdentity(fakeDevice(IPHONE4_SERIAL)));
            expect(report.usbId).toEqual('05ac:1227');
            expect(report.cpid).toEqual('8930');
            expect(report.secureRom).toEqual(true);
            expect(report.exploits).toEqualArray(['shatter']);
            expect(report.pwned).toEqual(undefined);
        });

        await it('reports a pwned device', async () => {
            const serial = `PWND:[SHAtter] ${IPHONE4_SERIAL}`;
            const report = describeDevice(readIdentity(fakeDevice(serial)));
            expect(report.pwned).toEqual('shatter');
        });

        await it('picks the exploit that fits the chip', async () => {
            expect(exploitForDevice('8930').name).toEqual('shatter');
            expect(exploitForDevice('8920').name).toEqual('limera1n');
            expect(exploitForDevice('8922').name).toEqual('limera1n');
            expect(exploitForDevice('8010').implemented).toEqual(false);
        });

        await it('refuses a chip with no known exploit', async () => {
            let refused = false;
            try {
                exploitForDevice('0000');
            } catch {
                refused = true;
            }
            expect(refused).toEqual(true);
        });
    });

    await describe('the plans', async () => {
        await it('names the exploit and its shellcode', async () => {
            const identity = readIdentity(fakeDevice(IPHONE4_SERIAL));
            const plan = shatterPlan(identity).join('\n');
            expect(plan.includes('SHAtter')).toEqual(true);
            expect(plan.includes('372')).toEqual(true);
        });

        await it('names the whole chain for limera1n', async () => {
            const identity = readIdentity(fakeDevice(IPHONE4_SERIAL));
            const plan = limera1nPlan(identity).join('\n');
            expect(plan.includes('limera1n')).toEqual(true);
            expect(plan.includes('openiBoot')).toEqual(true);
        });

        await it('names the stage that is about to run', async () => {
            const identity = readIdentity(fakeDevice(IPHONE4_SERIAL));
            const plan = bootPlan(identity, 'ibss').join('\n');
            expect(plan.includes("syringe's patched iBSS")).toEqual(true);
            expect(plan.includes('go')).toEqual(true);
        });

        await it('names the addresses of the kexec', async () => {
            const plan = kexecPlan({ zimage: 'zImage', dtb: 'n90.dtb' }).join('\n');
            expect(plan.includes('0x04000000')).toEqual(true);
            expect(plan.includes('0x0f000000')).toEqual(true);
            expect(plan.includes('0x0d000000')).toEqual(true);
        });
    });

    await describe('the reports', async () => {
        await it('prints the plan indented', async () => {
            expect(formatPlan(['a', 'b'])).toEqual('plan\n  a\n  b');
        });

        await it('prints the steps one per line', async () => {
            const text = formatSteps([
                { step: 'overflow_1', result: 'ok' },
                { step: 'overflow_2', result: 'ok' },
            ]);
            expect(text.includes('overflow_1\tok')).toEqual(true);
            expect(text.split('\n').length).toEqual(2);
        });

        await it('prints the device as JSON', async () => {
            const report = describeDevice(readIdentity(fakeDevice(IPHONE4_SERIAL)));
            const parsed = JSON.parse(deviceJson(report));
            expect(parsed.usbId).toEqual('05ac:1227');
            expect(parsed.cpid).toEqual('8930');
        });

        await it('prints the fetches', async () => {
            const text = formatFetches([
                { name: 'ibss', path: '/lib/ibss.bin', action: 'present' },
            ]);
            expect(text.includes('present')).toEqual(true);
            expect(text.includes('/lib/ibss.bin')).toEqual(true);
        });
    });

    await describe('the identity of a device', async () => {
        await it('reads the pwned mark out of the serial', async () => {
            const identity = parseDfuSerial('PWND:[SHAtter] CPID:8930');
            expect(identity.isPwned).toEqual(true);
            expect(identity.pwned).toEqual('shatter');
        });
    });
    await describe('the xiaomi command line', async () => {
        await it('reads the subcommand and its flags', () => {
            const options = parseOptions(['xiaomi', 'login', '--send-code', '--channel', 'email', '--json']);
            expect(options.command).toEqual('xiaomi');
            expect(options.xiaomi?.command).toEqual('login');
            expect(options.xiaomi?.sendCode).toEqual(true);
            expect(options.xiaomi?.channel).toEqual('email');
            expect(options.json).toEqual(true);
        });

        await it('keeps a phone number and a code apart from the command', () => {
            const options = parseOptions(['xiaomi', 'bind-phone', '--send-code', '--phone', '+491701234567']);
            expect(options.xiaomi?.command).toEqual('bind-phone');
            expect(options.xiaomi?.phone).toEqual('+491701234567');
        });

        await it('reads --email-code', () => {
            const options = parseOptions(['xiaomi', 'bind-phone', '--code', '1234', '--email-code', '5678']);
            expect(options.xiaomi?.emailCode).toEqual('5678');
        });

        await it('refuses a bind without a step or a number, before any request', async () => {
            for (const argv of [['xiaomi', 'bind-phone'], ['xiaomi', 'bind-phone', '--send-code']]) {
                let caught: unknown;
                try {
                    await runXiaomi(parseOptions(argv));
                } catch (error) {
                    caught = error;
                }
                expect(caught instanceof UsageError).toBe(true);
            }
        });

        await it('accepts --code - as a value, not a flag', () => {
            const options = parseOptions(['xiaomi', 'login', '--code', '-']);
            expect(options.xiaomi?.code).toEqual('-');
        });

        await it('refuses an unknown subcommand or channel', () => {
            expect(() => parseOptions(['xiaomi', 'nope'])).toThrow(/unknown xiaomi command/);
            expect(() => parseOptions(['xiaomi', 'login', '--channel', 'fax'])).toThrow(/unknown channel/);
        });

        await it('defaults to status', () => {
            expect(parseOptions(['xiaomi']).xiaomi?.command).toEqual('status');
        });
    });

};
