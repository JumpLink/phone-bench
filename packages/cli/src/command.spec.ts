// The command line and the MCP server, without a device.

import { describe, expect, it } from '@gjsify/unit';
import GLib from 'gi://GLib';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yargs from 'yargs';

import { BenchError, UsageError, unlockQuestion } from '@phone-bench/core';

import { linuxParams, runLinux } from '@phone-bench/host';

import { consent, requireYes } from './ask.js';
import { COMMANDS } from './commands/index.js';
import { linuxText } from './commands/linux.js';
import { cmdBindPhone, unlockCheckGuard, unlockGuard } from './commands/xiaomi.js';
import { McpServer, serveLines } from './mcp/server.js';
import { schema } from './mcp/tool.js';
import type { Tool } from './mcp/tool.js';
import { TOOLS } from './mcp/tools/index.js';

/** What the MCP server writes. */
interface Sent {
    readonly id?: unknown;
    readonly method?: string;
}

/** Parses a line without running the command; returns the arguments or the error. */
async function parse(line: string[]): Promise<Record<string, unknown> | Error> {
    const quiet = (command: (typeof COMMANDS)[number]): typeof command => ({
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

export default async () => {
    await describe('the command line', async () => {
        await it('refuses a mistyped flag instead of ignoring it', async () => {
            expect((await parse(['apple-pwn', '--exploit', '--dryrun'])) instanceof Error).toBe(true);
            expect((await parse(['nope'])) instanceof Error).toBe(true);
        });

        await it('reads the stage and refuses an unknown one', async () => {
            const options = (await parse(['apple-boot'])) as Record<string, unknown>;
            expect([options.stage, options.port, options.ecid]).toStrictEqual(['auto', undefined, undefined]);
            expect((await parse(['apple-boot', '--stage', 'x'])) instanceof Error).toBe(true);
        });

        await it('reads the flags of the Linux backup', async () => {
            const phone = ['--host', 'u@h', '--device', 'fajita'];
            const restore = (await parse(['linux-restore', ...phone, '--no-verify', '/s'])) as Record<
                string,
                unknown
            >;
            expect([restore.path, restore.verify, restore.dryRun]).toStrictEqual(['/s', false, false]);
            expect(restore.acceptNewHostKey).toBe(false);
            const fresh = (await parse(['linux-restore', ...phone, '--accept-new-host-key', '/s'])) as Record<
                string,
                unknown
            >;
            expect(fresh.acceptNewHostKey).toBe(true);
            expect(restore.allowUnverifiedPackages).toBe(false);
            const loose = (await parse([
                'linux-restore',
                ...phone,
                '--allow-unverified-packages',
                '/s',
            ])) as Record<string, unknown>;
            expect(loose.allowUnverifiedPackages).toBe(true);
            const confirmed = (await parse([
                'linux-restore',
                ...phone,
                '--confirm',
                'RESTORE fajita 0',
                '/s',
            ])) as Record<string, unknown>;
            expect(confirmed.confirm).toBe('RESTORE fajita 0');
            expect((await parse(['linux-snapshot', '/s'])) instanceof Error).toBe(true);
            expect((await parse(['linux-snapshot', ...phone])) instanceof Error).toBe(true);
            expect((await parse(['linux-keyring', ...phone])) instanceof Error).toBe(true);
            expect((await parse(['linux-snapshot', ...phone, '--no-verify', '/s'])) instanceof Error).toBe(
                true,
            );
        });

        await it('prints the plan and the short counts of the Linux backup', async () => {
            const plan = await runLinux(
                linuxParams({ action: 'snapshot', host: 'u@h', device: 'd', path: '/s', dry_run: true }),
            );
            expect(linuxText(plan).endsWith('\n  - MANIFEST.sha256 over every file')).toBe(true);
            const restorePlan = {
                action: 'restore',
                dry_run: true,
                plan: ['x'],
                confirm: 'RESTORE d abc',
            } as const;
            expect(linuxText(restorePlan).endsWith('\nConfirmation: RESTORE d abc')).toBe(true);
            const rows = [{ name: 'keyrings', before: 2, after: null, ok: false }];
            const text = linuxText({ action: 'restore', dry_run: false, ok: false, compare: { rows } });
            expect(text.split('\n').at(-1)).toBe('keyrings                2        - SHORT');
            expect(text.includes('compare')).toBe(false);
        });

        await it('refuses a bind without a step or a number, before any request', async () => {
            const base = { json: false, replace: false };
            for (const sendCode of [false, true]) {
                let caught: unknown;
                try {
                    await cmdBindPhone({ ...base, sendCode });
                } catch (error) {
                    caught = error;
                }
                expect(caught instanceof UsageError).toBe(true);
            }
        });
    });

    await describe('the xiaomi guards', async () => {
        const refuses = (run: () => void): string => {
            try {
                run();
                return '';
            } catch (error) {
                return String(error);
            }
        };

        await it('needs a terminal unless it is a dry run', async () => {
            const base = {
                json: false,
                saveSession: false,
                newToken: false,
                dryRun: false,
            };
            expect(refuses(() => unlockGuard(base, false)).includes('terminal')).toBe(true);
            expect(refuses(() => unlockGuard(base, true))).toBe('');
            expect(refuses(() => unlockGuard({ ...base, dryRun: true }, false))).toBe('');
        });

        await it('needs --yes when unlock-check has no terminal', async () => {
            const base = { json: false, yes: false, saveSession: false };
            expect(refuses(() => unlockCheckGuard(base, false)).includes('--yes')).toBe(true);
            expect(refuses(() => unlockCheckGuard(base, true))).toBe('');
            expect(refuses(() => unlockCheckGuard({ ...base, yes: true }, false))).toBe('');
        });

        await it('carries no password flag', async () => {
            for (const sub of ['status', 'unlock-check', 'unlock']) {
                expect((await parse(['xiaomi', sub, '--password', 'x'])) instanceof Error).toBe(true);
            }
        });
    });

    await describe('the question before something is erased', async () => {
        const question = unlockQuestion('apollo', 'FAKE0001');
        const said = (answer: string | undefined, interactive = true): string => {
            let shown = '';
            try {
                requireYes(question, (prompt) => ((shown = prompt), answer), interactive);
                return `yes ${shown}`;
            } catch (error) {
                return String(error);
            }
        };

        await it('names the phone and what is lost, and takes only a yes', async () => {
            const yes = said('Ja');
            for (const part of [
                'yes ',
                'Mi 10T Pro',
                'FAKE0001',
                'photos',
                'cannot bring it back',
                '[y/N]',
            ]) {
                expect(yes).toContain(part);
            }
            expect(said('y')).toContain('yes ');
            for (const no of ['', 'n', 'nein', 'ERASE apollo', undefined]) {
                expect(said(no)).toContain('nothing was changed');
            }
            expect(said('y', false)).toContain('at a terminal');
        });

        /** A client that can show a question and answers it with these lines. */
        const talk = async (capabilities: object, ...replies: ((id: unknown) => object)[]) => {
            const out: Sent[] = [];
            const call = { name: 'wipe', arguments: {} };
            const start = [
                { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities } },
                { id: 2, method: 'tools/call', params: call },
            ];
            const lines = start.map((one) => JSON.stringify(one));
            const wipe: Tool = {
                name: 'wipe',
                description: 'd',
                inputSchema: schema(),
                readOnly: false,
                handler: async (_args, ask) =>
                    ask === undefined ? 'cannot ask' : (await ask(question)) ? 'wiped' : 'kept',
            };
            await serveLines(new McpServer([wipe], true), {
                read: async () => {
                    const asked = out.filter(({ method }) => method === 'elicitation/create').at(-1);
                    const reply = asked === undefined ? undefined : replies.shift();
                    return reply === undefined ? lines.shift() : JSON.stringify(reply(asked?.id));
                },
                write: (line) => void out.push(JSON.parse(line) as Sent),
            });
            return out;
        };
        const elicitation = { elicitation: {} };
        const wiped = (out: Sent[]) => JSON.stringify(out.find(({ id }) => id === 2));

        await it('goes to the person through the MCP client', async () => {
            const out = await talk(elicitation, (id) => ({ id, result: { action: 'accept' } }));
            expect(JSON.stringify(out[1])).toContain('Mi 10T Pro');
            expect(wiped(out)).toContain('wiped');
            expect(wiped(await talk(elicitation, (id) => ({ id, result: { action: 'decline' } })))).toContain(
                'kept',
            );
        });

        await it('is no yes when the client cannot ask, cancels or goes away', async () => {
            expect(wiped(await talk({}))).toContain('cannot ask');
            const silent = [
                await talk(elicitation, (id) => ({ id, result: { action: 'cancel' } })),
                await talk(elicitation, (id) => ({ id, error: { message: 'no screen' } })),
                await talk(elicitation, () => ({
                    method: 'notifications/cancelled',
                    params: { requestId: 2 },
                })),
                await talk(elicitation),
            ];
            for (const out of silent) expect(wiped(out)).toContain('nothing was changed');
        });

        await it('goes before any confirm text of the agent', async () => {
            const plan = { question, confirm: 'the text of the plan' };
            let asked = 0;
            const says = (yes: boolean) => async () => ((asked += 1), yes);
            expect(await consent(says(true), 'from the agent', plan)).toBe('the text of the plan');
            let text = '';
            try {
                await consent(says(false), 'the text of the plan', plan);
            } catch (error) {
                text = String(error);
            }
            expect([asked, text.includes('nothing was changed')]).toStrictEqual([2, true]);
            // Without a client that can ask, the agent has to do it.
            expect(await consent(undefined, 'from the agent', plan)).toBe('from the agent');
            expect(await consent(undefined, undefined, plan)).toBe(undefined);
        });

        await it('lets other messages wait, and answers a ping', async () => {
            const out = await talk(
                elicitation,
                () => ({ id: 7, method: 'tools/list' }),
                () => ({ id: 8, method: 'ping' }),
                (id) => ({ id, result: { action: 'accept' } }),
            );
            expect(out.slice(2).map(({ id }) => id)).toStrictEqual([8, 2, 7]);
        });
    });

    await describe('the MCP server', async () => {
        const tools: Tool[] = [
            {
                name: 'look',
                description: 'd',
                inputSchema: schema({ n: { type: 'integer' } }, ['n']),
                readOnly: true,
                handler: ({ n }) => ({ n }),
            },
            {
                name: 'wipe',
                description: 'd',
                inputSchema: schema(),
                readOnly: false,
                destructive: true,
                handler: () => {
                    throw new BenchError('refused');
                },
            },
        ];
        type Answer = { result?: Record<string, unknown>; error?: { code: number } };
        const ask = async (server: McpServer, method: string, params: object = {}) =>
            (await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }))) as Answer;

        await it('lists the writing tools only when they are allowed', async () => {
            const names = async (allow: boolean) => {
                const { result } = await ask(new McpServer(tools, allow), 'tools/list');
                return (result as { tools: { name: string }[] }).tools.map((tool) => tool.name);
            };
            expect(await names(false)).toStrictEqual(['look']);
            expect(await names(true)).toStrictEqual(['look', 'wipe']);
            expect((await ask(new McpServer(tools, false), 'tools/call', { name: 'wipe' })).error?.code).toBe(
                -32602,
            );
        });

        await it('answers a call as JSON text and a failure as a tool error', async () => {
            const server = new McpServer(tools, true);
            const content = async (params: object) =>
                (await ask(server, 'tools/call', params)).result as {
                    content: { text: string }[];
                    isError?: boolean;
                };
            expect((await content({ name: 'look', arguments: { n: 2 } })).content[0]?.text).toBe('{"n":2}');
            expect((await content({ name: 'look' })).isError).toBe(true);
            expect((await content({ name: 'look', arguments: { n: 1, x: 1 } })).isError).toBe(true);
            expect((await content({ name: 'wipe' })).content[0]?.text).toBe('BenchError: refused');
        });

        await it('speaks the protocol', async () => {
            const server = new McpServer(tools, true);
            expect(
                (await ask(server, 'initialize', { protocolVersion: '2025-03-26' })).result?.protocolVersion,
            ).toBe('2025-03-26');
            expect((await ask(server, 'initialize', { protocolVersion: 'x' })).result?.protocolVersion).toBe(
                '2025-06-18',
            );
            expect((await ask(server, 'nope')).error?.code).toBe(-32601);
            expect(((await server.handleLine('{')) as Answer).error?.code).toBe(-32700);
            expect(((await server.handleLine('[]')) as Answer).error?.code).toBe(-32600);
            expect(await server.handleLine('{"method":"notifications/initialized"}')).toBe(undefined);
        });

        await it('marks the Linux and M7 tools as writing, all but the status', async () => {
            const own = TOOLS.filter((tool) => /^(linux|m7)_/.test(tool.name));
            const names = (keep: (tool: Tool) => boolean) =>
                own
                    .filter(keep)
                    .map((tool) => tool.name)
                    .sort();
            expect(own.length).toBe(9);
            expect(names((tool) => tool.readOnly)).toStrictEqual(['m7_status']);
            expect(names((tool) => tool.destructive === true)).toStrictEqual([
                'linux_keyring',
                'linux_restore',
                'm7_console',
                'm7_flash_boot',
                'm7_restart',
            ]);
            expect(names((tool) => !tool.readOnly && tool.destructive !== true)).toStrictEqual([
                'linux_snapshot',
                'm7_netroot',
                'm7_pstore',
            ]);
            // A password is only ever named by its file.
            for (const tool of own) {
                const inputs = Object.keys(tool.inputSchema.properties as object);
                // Only a person on the command line may install a deb no checksum vouches for.
                expect(inputs.includes('allow_unverified_packages')).toBe(false);
                if (tool.name.startsWith('linux_')) {
                    // The caller may accept a new key, but never names it.
                    expect(inputs.includes('accept_new_host_key')).toBe(true);
                    expect(inputs.includes('host_key_fingerprint')).toBe(false);
                }
                expect(inputs.every((name) => !name.includes('password') || name.endsWith('_file'))).toBe(
                    true,
                );
            }
        });

        await it('takes a Linux phone only from the file its owner wrote, by device name', async () => {
            const directory = mkdtempSync(join(tmpdir(), 'phone-bench-cli-'));
            const previous = GLib.getenv('XDG_CONFIG_HOME');
            try {
                GLib.setenv('XDG_CONFIG_HOME', directory, true);
                const linux = TOOLS.filter((tool) => tool.name.startsWith('linux_'));
                for (const tool of linux) {
                    const inputs = Object.keys(tool.inputSchema.properties as object);
                    expect(inputs.some((name) => name === 'host' || name.endsWith('password_file'))).toBe(
                        false,
                    );
                    expect(tool.inputSchema.required).toStrictEqual(
                        tool.name === 'linux_keyring' ? ['device'] : ['device', 'path'],
                    );
                }
                const snapshot = linux.find((tool) => tool.name === 'linux_snapshot') as Tool;
                const ask = async (args: Record<string, unknown>): Promise<unknown> => {
                    try {
                        return await snapshot.handler(args);
                    } catch (error) {
                        return error;
                    }
                };
                const request = { device: 'fajita', path: join(directory, 'snap'), dry_run: true };
                expect(String(await ask(request)).includes('linux-phones.json')).toBe(true);
                mkdirSync(join(directory, 'phone-bench'));
                const file = join(directory, 'phone-bench', 'linux-phones.json');
                writeFileSync(file, JSON.stringify({ fajita: { host: 'u@h' } }));
                chmodSync(file, 0o600);
                const plan = (await ask(request)) as { dry_run: boolean; plan: string[] };
                expect(plan.dry_run && plan.plan.length > 0).toBe(true);
                expect(String(await ask({ ...request, device: 'other' })).includes('not in')).toBe(true);
                // A restore needs the confirm text of its dry run; without it no job starts.
                const restore = linux.find((tool) => tool.name === 'linux_restore') as Tool;
                const restoreRequest = { device: 'fajita', path: directory };
                let refused: unknown;
                try {
                    await restore.handler(restoreRequest);
                } catch (error) {
                    refused = error;
                }
                expect(String(refused).includes('not confirmed')).toBe(true);
                expect(restore.inputSchema.required).toStrictEqual(['device', 'path']);
                // Accepting a new key needs the fingerprint from the owner's file, not from the caller.
                const accept = { ...request, accept_new_host_key: true };
                const fingerprint = 'SHA256:MSM5K1jQ3HJ4grfxjaRGr1o40qL2ds3+roJdIUJMTlQ';
                expect(
                    String(await ask({ ...accept, host_key_fingerprint: fingerprint })).includes('owner'),
                ).toBe(true);
                writeFileSync(
                    file,
                    JSON.stringify({ fajita: { host: 'u@h', host_key_fingerprint: fingerprint } }),
                );
                const planned = (await ask(accept)) as { plan: string[] };
                expect(planned.plan[0]?.includes('forget the stored host key')).toBe(true);
            } finally {
                if (previous === null) GLib.unsetenv('XDG_CONFIG_HOME');
                else GLib.setenv('XDG_CONFIG_HOME', previous, true);
                rmSync(directory, { recursive: true, force: true });
            }
        });

        await it('unlocks a phone only as a destructive tool and takes no password', async () => {
            const names = TOOLS.map((tool) => tool.name);
            expect(new Set(names).size).toBe(names.length);
            const xiaomi = TOOLS.filter((entry) => entry.name.startsWith('xiaomi_'));
            expect(xiaomi.map((tool) => tool.name)).toStrictEqual([
                'xiaomi_status',
                'xiaomi_unlock_check',
                'xiaomi_unlock',
                'xiaomi_login_send_code',
                'xiaomi_login_verify',
                'xiaomi_bind_phone_send',
                'xiaomi_bind_phone_verify',
            ]);
            // The status only reads; the check can burn the month's token, so it needs --allow-write.
            expect(xiaomi.filter((tool) => tool.readOnly).map((tool) => tool.name)).toStrictEqual([
                'xiaomi_status',
            ]);
            const check = xiaomi.find((tool) => tool.name === 'xiaomi_unlock_check') as Tool;
            expect(check.inputSchema.required).toStrictEqual(['accept_token_burn']);
            expect(xiaomi.filter((tool) => tool.destructive).map((tool) => tool.name)).toStrictEqual([
                'xiaomi_unlock',
            ]);
            for (const tool of xiaomi) {
                const inputs = Object.keys(tool.inputSchema.properties as object);
                expect(inputs.some((name) => /password|token$|user/.test(name))).toBe(false);
            }
        });
    });
};
