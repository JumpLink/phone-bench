// The Apple and camera surface of the CLI and the MCP server: the port of
// the McpTests in test_apple.py plus the command and flag contract.
//
// The MCP tool names, schemas and read-only flags are a contract other
// agents read, so they are pinned here exactly.

import { describe, expect, it } from '@gjsify/unit';
import yargs from 'yargs';

import { McpServer } from './mcp/server.js';
import { TOOLS } from './mcp/tools/index.js';
import { COMMANDS } from './commands/index.js';

/** The tools of my slice, as the Python server lists them. */
const APPLE_AND_CAMERA = [
    'apple_status',
    'apple_dfu_pwn',
    'apple_boot',
    'apple_oib',
    'apple_linux',
    'apple_screenshot',
    'apple_key',
    'camera_list',
    'camera_capture',
    'apple_fetch',
];

/** The commands of my slice, as apple.py and camera.py declare them. */
const COMMAND_NAMES = [
    'apple-status',
    'apple-dfu-enter',
    'apple-fetch',
    'apple-pwn',
    'apple-boot',
    'apple-watch',
    'apple-oib',
    'apple-linux',
    'apple-screenshot',
    'apple-key',
    'apple-kexec',
    'apple-tools',
    'buttons',
    'camera',
];

/** A yargs parser with one command's options, without running its handler. */
function parserFor(name: string) {
    const module = COMMANDS.find((candidate) => String(candidate.command).split(' ')[0] === name);
    if (module === undefined) throw new Error(`no command ${name}`);
    const parser = yargs([]).exitProcess(false).help(false).version(false);
    (module.builder as (y: unknown) => unknown)(parser);
    return parser;
}

export default async () => {
    await describe('the MCP tools of the Apple bench', async () => {
        await it('lists the reading tools without --allow-write and the writing ones with it', () => {
            const readOnly = new McpServer(TOOLS, false).tools.map((tool) => tool.name);
            const writable = new McpServer(TOOLS, true).tools.map((tool) => tool.name);
            expect(readOnly.includes('apple_status')).toEqual(true);
            expect(readOnly.includes('camera_list')).toEqual(true);
            expect(readOnly.includes('apple_dfu_pwn')).toEqual(false);
            expect(writable.includes('apple_dfu_pwn')).toEqual(true);
            expect(writable.includes('apple_fetch')).toEqual(true);
            for (const name of APPLE_AND_CAMERA) expect(writable.includes(name)).toEqual(true);
        });

        await it('keeps the Python schema of apple_dfu_pwn', () => {
            const tool = TOOLS.find((candidate) => candidate.name === 'apple_dfu_pwn');
            expect(tool?.inputSchema).toStrictEqual({
                type: 'object',
                properties: {
                    port: {
                        type: 'string',
                        description: 'USB sysfs name of one device from apple_status, e.g. 1-9',
                    },
                    ecid: {
                        type: 'string',
                        description: 'chip ID from apple_status, when several are in DFU',
                    },
                    exploit: {
                        type: 'string',
                        enum: ['shatter', 'limera1n'],
                        description: 'override the exploit the chip gets by default',
                    },
                    wait_seconds: {
                        type: 'number',
                        description: 'wait this long for DFU mode first (1 to 3600)',
                    },
                },
                required: [],
                additionalProperties: false,
            });
            expect(tool?.readOnly).toEqual(false);
        });

        await it('keeps the file and command schemas of apple_oib and apple_linux', () => {
            const oib = TOOLS.find((candidate) => candidate.name === 'apple_oib');
            expect(oib?.readOnly).toEqual(false);
            const oibProperties = oib?.inputSchema.properties as Record<string, unknown>;
            expect(Object.keys(oibProperties)).toStrictEqual(['port', 'commands', 'files', 'jump']);
            const files = oibProperties['files'] as { items: { required: string[] } };
            expect(files.items.required).toStrictEqual(['path', 'address']);

            const linux = TOOLS.find((candidate) => candidate.name === 'apple_linux');
            expect(linux?.readOnly).toEqual(false);
            expect(Object.keys(linux?.inputSchema.properties as Record<string, unknown>)).toStrictEqual([
                'commands',
                'host',
                'port',
                'timeout',
            ]);
        });

        await it('requires the keys of apple_key', () => {
            const key = TOOLS.find((candidate) => candidate.name === 'apple_key');
            expect(key?.inputSchema.required).toStrictEqual(['keys']);
            const properties = key?.inputSchema.properties as
                | Record<string, { items: { enum: string[] } }>
                | undefined;
            expect(properties?.['keys']?.items.enum).toStrictEqual([
                'home',
                'power',
                'volup',
                'voldown',
                'ringer',
            ]);
        });
    });

    await describe('the Apple and camera commands', async () => {
        await it('declares every Python command', () => {
            const names = COMMANDS.map((module) => String(module.command).split(' ')[0]);
            for (const name of COMMAND_NAMES) expect(names.includes(name)).toEqual(true);
        });

        await it('keeps the flags and defaults of apple-kexec', async () => {
            const args = await parserFor('apple-kexec')
                .option('zimage', { type: 'string' })
                .option('dtb', { type: 'string' })
                .parse(['--zimage', 'z', '--dtb', 'd', '--load-only']);
            expect(args.loadOnly).toEqual(true);
            expect(args.serveAddress).toEqual('10.0.0.1');
            expect(args.host).toEqual('10.0.0.2');
            expect(args.port).toEqual(2323);
        });

        await it('keeps the flags of apple-tools', async () => {
            const args = await parserFor('apple-tools').parse(['--from', '/x', '--file', 'a', '--file', 'b']);
            expect([args.from, args.file]).toStrictEqual(['/x', ['a', 'b']]);
            expect(args.serveAddress).toEqual('10.0.0.1');
        });

        await it('keeps the options of apple-pwn and apple-boot', async () => {
            const pwn = await parserFor('apple-pwn').parse([
                '--exploit',
                'shatter',
                '--wait',
                '120',
                '--dry-run',
            ]);
            expect([pwn.exploit, pwn.wait, pwn.dryRun]).toStrictEqual(['shatter', 120, true]);
            const boot = await parserFor('apple-boot').parse([]);
            expect([boot.stage, boot.port]).toStrictEqual(['auto', undefined]);
        });

        await it('keeps the keys and the box command as positionals', async () => {
            const quiet = COMMANDS.map((module) => ({ ...module, handler: () => undefined }));
            const parseLine = async (line: string[]) =>
                (await yargs(line).command(quiet).exitProcess(false).parseAsync()) as Record<string, unknown>;
            const key = await parseLine(['apple-key', 'home', 'power']);
            expect(key.keys).toStrictEqual(['home', 'power']);
            expect(key.hold).toEqual(100);
            const box = await parseLine(['buttons', 'press', 'home', '500']);
            expect(box.command).toStrictEqual(['press', 'home', '500']);
            expect(box.timeout).toEqual(60);
        });

        await it("keeps the camera's size default", async () => {
            const args = await parserFor('camera').parse([]);
            expect([args.device, args.size, args.output]).toStrictEqual([
                '/dev/video1',
                '640x480',
                'camera.png',
            ]);
        });
    });
};
