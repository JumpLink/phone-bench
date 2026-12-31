// The Switch commands and tools, without a device.
//
// WHAT IS TESTED HERE. The parsed flags and their defaults, and the MCP
// tools' names and gates. A tool call that would touch a card is only made
// with an argument the guards refuse before the first UDisks call.

import { describe, expect, it } from '@gjsify/unit';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yargs from 'yargs';

import { LeaseBusy, UsageError, sha256Hex } from '@phone-bench/core';

import { COMMANDS } from './commands/index.js';
import { cmdInject, cmdUdevRule } from './commands/switch.js';
import { McpServer } from './mcp/server.js';
import { TOOLS } from './mcp/tools/index.js';

/** Parses a line without running the command; returns the arguments or the error. */
async function parse(line: string[]): Promise<Record<string, unknown> | Error> {
    const quiet = (command: (typeof COMMANDS)[number]): (typeof COMMANDS)[number] => ({
        ...command,
        handler: () => undefined,
    });
    try {
        return (await yargs(line)
            .command(COMMANDS.map(quiet))
            .strict()
            .exitProcess(false)
            .fail((message, error) => {
                throw error ?? new UsageError(message);
            })
            .parseAsync()) as Record<string, unknown>;
    } catch (error) {
        return error as Error;
    }
}

type Answer = { result?: Record<string, unknown>; error?: { code: number } };

/** Runs `work` with console.log collected instead of printed. */
async function output(work: () => Promise<unknown> | unknown): Promise<string[]> {
    const lines: string[] = [];
    const saved = console.log;
    console.log = (...args: unknown[]) => {
        lines.push(args.map((arg) => String(arg)).join(' '));
    };
    try {
        await work();
    } finally {
        console.log = saved;
    }
    return lines;
}

/** hekate's version block behind the boot config, as a payload has it. */
function fakeHekate(): Uint8Array {
    const payload = new Uint8Array(0x94 + 0x84 + 8 + 64);
    payload.fill(0x11, 0, 0x94);
    payload.set(new TextEncoder().encode('ICTC6551'), 0x94 + 0x84);
    return payload;
}

export default async () => {
    await describe('the Switch commands', async () => {
        await it('keeps the Python flags and defaults of inject', async () => {
            const options = (await parse(['inject', 'payload.bin'])) as Record<string, unknown>;
            expect([
                options.payload,
                options.purpose,
                options.timeout,
                options.wait,
                options.dryRun,
            ]).toStrictEqual(['payload.bin', 'switch-rcm-payload', 1000, false, false]);
        });

        await it('refuses --device together with --port', async () => {
            expect(
                (await parse(['inject', '--device', 'switch-1-2', '--port', '1-2', 'p.bin'])) instanceof
                    Error,
            ).toBe(true);
        });

        await it('takes only sd for the hekate UMS target', async () => {
            const options = (await parse(['inject', '--hekate-ums', 'sd', 'p.bin'])) as Record<
                string,
                unknown
            >;
            expect(options.hekateUms).toBe('sd');
            expect((await parse(['inject', '--hekate-ums', 'emmc-gpp', 'p.bin'])) instanceof Error).toBe(
                true,
            );
        });

        await it('requires the size confirmation of sd-partition', async () => {
            expect((await parse(['sd-partition', '/dev/sdc'])) instanceof Error).toBe(true);
            const options = (await parse([
                'sd-partition',
                '/dev/sdc',
                '--linux-gib',
                '64',
                '--confirm-bytes',
                '123',
            ])) as Record<string, unknown>;
            expect([options.device, options.linuxGib, options.confirmBytes, options.dryRun]).toStrictEqual([
                '/dev/sdc',
                64,
                123,
                false,
            ]);
        });

        await it('needs a pin for a hekate boot config', async () => {
            await expect(
                cmdInject({
                    payload: 'payload.bin',
                    purpose: 'p',
                    timeout: 1000,
                    wait: false,
                    dryRun: false,
                    hekateUms: 'sd',
                    json: false,
                }),
            ).rejects.toThrow(/require --expect-sha256/);
        });

        await it('refuses --wait without a pin and --wait-timeout without --wait', async () => {
            const base = { payload: 'payload.bin', purpose: 'p', timeout: 1000, dryRun: false, json: false };
            await expect(cmdInject({ ...base, wait: true })).rejects.toThrow(
                /--wait requires --expect-sha256/,
            );
            await expect(cmdInject({ ...base, wait: false, waitTimeout: 5 })).rejects.toThrow(
                /--wait-timeout requires --wait/,
            );
        });

        await it('forwards the wait options to the injection', async () => {
            const expected = 'a'.repeat(64);
            const seen: { waitTimeout?: number; expectedSha256?: string }[] = [];
            await cmdInject(
                {
                    payload: 'payload.bin',
                    purpose: 'p',
                    timeout: 1000,
                    wait: true,
                    waitTimeout: 5,
                    expectSha256: expected,
                    dryRun: false,
                    json: false,
                },
                async (_path, options) => {
                    seen.push(options ?? {});
                    return {
                        target: { device_id: 'switch-1-2', usb_path: '1-2' },
                        payload_bytes: 7,
                        payload_sha256: expected,
                        urb_status: -19,
                    };
                },
            );
            expect(seen[0]?.waitTimeout).toBe(5);
            expect(seen[0]?.expectedSha256).toBe(expected);
        });

        await it('keeps the shared exit code of a busy lease', async () => {
            let caught: unknown;
            try {
                await cmdInject(
                    {
                        payload: 'payload.bin',
                        purpose: 'p',
                        timeout: 1000,
                        wait: false,
                        dryRun: false,
                        json: false,
                    },
                    async () => {
                        throw new LeaseBusy('switch-1-2 is leased');
                    },
                );
            } catch (error) {
                caught = error;
            }
            expect(caught instanceof LeaseBusy).toBe(true);
            expect((caught as LeaseBusy).exitCode).toBe(75);
        });

        await it('reports the trigger URB status', async () => {
            const lines = await output(() =>
                cmdInject(
                    {
                        payload: 'payload.bin',
                        purpose: 'p',
                        timeout: 1000,
                        wait: false,
                        dryRun: false,
                        json: false,
                    },
                    async () => ({
                        trigger_accepted: true,
                        target: { device_id: 'switch-1-2', usb_path: '1-2' },
                        written_bytes: 17 * 4096,
                        urb_status: -19,
                        payload_bytes: 7,
                        payload_sha256: 'a'.repeat(64),
                        envelope_bytes: 17 * 4096,
                        usb_chunks: 17,
                        max_envelope_bytes: 192 * 1024,
                        max_payload_bytes: 0x1fd58,
                    }),
                ),
            );
            expect(lines.join('\n').includes('RCM trigger submitted')).toBe(true);
            expect(lines.join('\n').includes('Trigger URB status: -19')).toBe(true);
        });

        await it('prints the dry run of a payload without USB', async () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-dry-cli-'));
            try {
                const payload = join(root, 'payload.bin');
                writeFileSync(payload, 'payload');
                const lines = await output(() =>
                    cmdInject({
                        payload,
                        purpose: 'p',
                        timeout: 1000,
                        wait: false,
                        dryRun: true,
                        json: true,
                    }),
                );
                const record = JSON.parse(lines.join('\n')) as Record<string, unknown>;
                expect(record.dry_run).toBe(true);
                expect(record.payload_bytes).toBe(7);
                expect(record.payload_sha256).toBe(sha256Hex(new TextEncoder().encode('payload')));
                expect(record.envelope_bytes).toBe(17 * 0x1000);
                expect(record.usb_chunks).toBe(17);
                expect(record.written_bytes).toBe(17 * 0x1000);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it('prints the boot config of a dry run', async () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-dry-hekate-'));
            try {
                const payload = join(root, 'hekate.bin');
                const bytes = fakeHekate();
                writeFileSync(payload, bytes);
                const lines = await output(() =>
                    cmdInject({
                        payload,
                        purpose: 'p',
                        timeout: 1000,
                        wait: false,
                        dryRun: true,
                        json: true,
                        expectSha256: sha256Hex(bytes),
                        hekateId: 'VIBENXL',
                    }),
                );
                expect((JSON.parse(lines.join('\n')) as Record<string, unknown>).hekate_boot).toStrictEqual({
                    entry_id: 'VIBENXL',
                });
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it('prints the uaccess udev rules without an automatic payload', async () => {
            const lines = await output(() => {
                cmdUdevRule();
            });
            expect(lines).toStrictEqual([
                'SUBSYSTEM=="usb", ATTR{idVendor}=="0955", ATTR{idProduct}=="7321", TAG+="uaccess"',
                'SUBSYSTEM=="usb", ATTR{idVendor}=="11ec", ATTR{idProduct}=="a7e3", TAG+="uaccess"',
                'SUBSYSTEM=="usb", ATTR{idVendor}=="057e", ATTR{idProduct}=="3000", TAG+="uaccess"',
                'SUBSYSTEM=="usb", ATTR{idVendor}=="05ac", ATTR{idProduct}=="1227", TAG+="uaccess"',
                'SUBSYSTEM=="usb", ATTR{idVendor}=="05ac", ATTR{idProduct}=="1281", TAG+="uaccess"',
                'SUBSYSTEM=="usb", ATTR{idVendor}=="0525", ATTR{idProduct}=="1280", TAG+="uaccess"',
            ]);
            expect(lines.join('\n').includes('RUN+=')).toBe(false);
        });

        await it('defaults root-install to the console Linux partition', async () => {
            const options = (await parse(['root-install', 'rootfs.img'])) as Record<string, unknown>;
            expect(options.partition).toBe('/dev/mmcblk0p2');
            expect((await parse(['root-install'])) instanceof Error).toBe(true);
        });

        await it('takes the arguments of switch-boot.sh', async () => {
            const options = (await parse(['switch-boot', 'id', 'VIBENXL', '--queue'])) as Record<
                string,
                unknown
            >;
            expect([options.target, options.id, options.queue]).toStrictEqual(['id', 'VIBENXL', true]);
            expect((await parse(['switch-boot', 'rcm'])) instanceof Error).toBe(true);
        });

        await it('keeps the Python flags of inventory and diagnose', async () => {
            const inventory = (await parse(['inventory'])) as Record<string, unknown>;
            expect(inventory.json).toBe(false);
            const diagnose = (await parse(['diagnose', '2002-2629'])) as Record<string, unknown>;
            expect([diagnose.code, diagnose.json]).toStrictEqual(['2002-2629', false]);
            expect((await parse(['diagnose'])) instanceof Error).toBe(true);
        });
    });

    await describe('the Switch MCP tools', async () => {
        const ask = async (
            server: McpServer,
            params: object,
        ): Promise<Answer & { result?: Record<string, unknown> }> =>
            (await server.handleLine(
                JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
            )) as Answer;
        const content = (answer: Answer) =>
            answer.result as { content: { text: string }[]; isError?: boolean };

        await it('registers the slice with the Python gates', () => {
            const tools = new Map(TOOLS.map((tool) => [tool.name, tool]));
            const mine = [
                'scan',
                'inventory',
                'diagnose',
                'boot_queue',
                'boot_queue_clear',
                'switch_boot',
                'sd_status',
                'sd_job',
                'sd_mount',
                'sd_eject',
                'sd_copy',
                'root_install',
                'sd_fix_archive_bit',
                'sd_partition',
                'sd_format_linux',
            ];
            for (const name of mine) expect(tools.has(name)).toBe(true);
            for (const name of ['scan', 'inventory', 'diagnose', 'boot_queue', 'sd_status', 'sd_job']) {
                expect(tools.get(name)?.readOnly).toBe(true);
            }
            expect(tools.get('boot_queue_clear')?.readOnly).toBe(false);
            expect(tools.get('switch_boot')?.readOnly).toBe(false);
            expect(tools.get('switch_boot')?.inputSchema.required).toStrictEqual(['target']);
            for (const name of ['sd_partition', 'sd_format_linux']) {
                expect(tools.get(name)?.destructive).toBe(true);
            }
            expect(tools.get('sd_copy')?.inputSchema.required).toStrictEqual([
                'direction',
                'device',
                'host_dir',
            ]);
            expect(tools.get('root_install')?.inputSchema.required).toStrictEqual(['image']);
        });

        await it('refuses a partition name that is not a whole disk', async () => {
            const answer = content(
                await ask(new McpServer(TOOLS, true), {
                    name: 'sd_partition',
                    arguments: { device: '/dev/sdc1', linux_gib: 64, confirm_bytes: 1 },
                }),
            );
            expect(answer.isError).toBe(true);
            expect(answer.content[0]?.text.includes('whole disk')).toBe(true);
        });

        await it('explains a code through the tool and refuses an unknown one', async () => {
            const server = new McpServer(TOOLS, true);
            const known = content(await ask(server, { name: 'diagnose', arguments: { code: '0x148a02' } }));
            expect(known.isError).toBeUndefined();
            expect((JSON.parse(known.content[0]?.text ?? '{}') as { code?: string }).code).toBe('2002-2629');
            const unknown = content(
                await ask(server, { name: 'diagnose', arguments: { code: '9999-0000' } }),
            );
            expect(unknown.isError).toBe(true);
            expect(unknown.content[0]?.text.includes('unsupported error code')).toBe(true);
        });
    });
};
