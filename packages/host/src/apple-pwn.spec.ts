// The pwn run's dry run: it builds the payload without opening USB, the
// port of test_apple.py's dry-run cases.

import { describe, expect, it } from '@gjsify/unit';

import { PLACEHOLDER_BASE, UsageError } from '@phone-bench/core';

import { pwn } from './apple-pwn.js';

/** The synthetic shellcode: filler and the placeholder table. */
function syntheticShellcode(): Uint8Array {
    const data = new Uint8Array(280 + 22 * 4);
    data.fill(0x11, 0, 280);
    const view = new DataView(data.buffer);
    for (let index = 0; index < 22; index++) view.setUint32(280 + index * 4, PLACEHOLDER_BASE + index, true);
    return data;
}

export default async () => {
    await describe('the pwn dry run', async () => {
        await it('builds the limera1n payload without USB', async () => {
            const record = await pwn(
                { dryRun: true, exploit: 'limera1n' },
                { discoverDevices: () => [], loadShellcode: () => syntheticShellcode() },
            );
            expect([record.exploit, record.bootrom, record.payload_bytes]).toStrictEqual([
                'limera1n',
                '574.4',
                1392,
            ]);
            expect(typeof record.payload_sha256).toEqual('string');
        });

        await it('builds the SHAtter payload for the iPhone 4 default', async () => {
            const record = await pwn(
                { dryRun: true, exploit: 'shatter' },
                { discoverDevices: () => [], loadShellcode: () => syntheticShellcode() },
            );
            expect([record.exploit, record.bootrom, record.payload_bytes]).toStrictEqual([
                'shatter',
                '574.4',
                456,
            ]);
        });

        await it('refuses an unknown exploit', async () => {
            let raised: unknown;
            try {
                await pwn({ dryRun: true, exploit: 'checkm8' }, { discoverDevices: () => [] });
            } catch (error) {
                raised = error;
            }
            expect(raised instanceof UsageError).toEqual(true);
        });

        await it('refuses a chip no exploit is known for instead of crashing', async () => {
            // apple.py indexes exploit_for(fields)["name"] and raises TypeError
            // for an unknown chip; the port reports it as a bench error.
            let raised: unknown;
            try {
                await pwn(
                    { dryRun: true },
                    {
                        discoverDevices: () => [
                            {
                                sysfsName: '1-3',
                                bus: 1,
                                address: 67,
                                vendor: 0x05ac,
                                product: '1227',
                                serial: 'CPID:0000',
                            },
                        ],
                        loadShellcode: () => syntheticShellcode(),
                    },
                );
            } catch (error) {
                raised = error;
            }
            expect(String(raised)).toContain('no known bootrom exploit');
        });
    });
};
