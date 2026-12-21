// The command and the tools for a running Switch, without a console.

import { describe, expect, it } from '@gjsify/unit';
import GLib from 'gi://GLib';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WORKERS } from './commands/job.js';
import { McpServer } from './mcp/server.js';
import { switchLinkTools } from './mcp/tools/switch-link.js';

/** Runs `work` with a configuration and a cache of its own. */
async function inHome(work: (home: string) => Promise<void>): Promise<void> {
    const home = mkdtempSync(join(tmpdir(), 'phone-bench-switch-tools-'));
    const names = ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME'];
    const saved = names.map((name) => GLib.getenv(name));
    for (const name of names) GLib.setenv(name, home, true);
    try {
        await work(home);
    } finally {
        names.forEach((name, i) => {
            const value = saved[i];
            if (value === null || value === undefined) GLib.unsetenv(name);
            else GLib.setenv(name, value, true);
        });
        rmSync(home, { recursive: true, force: true });
    }
}

interface Reply {
    result: { isError?: boolean; content: { text: string }[] };
}

async function call(name: string, args: object): Promise<{ failed: boolean; text: string }> {
    const reply = (await new McpServer(switchLinkTools, true).handle({
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
    })) as Reply;
    return { failed: reply.result.isError === true, text: reply.result.content[0]?.text ?? '' };
}

export default async () => {
    await describe('the tools for a running Switch', async () => {
        await it('mark what only reads, and what loses data', async () => {
            const named = (keep: (tool: (typeof switchLinkTools)[number]) => boolean) =>
                switchLinkTools.filter(keep).map((tool) => tool.name);
            expect(named((tool) => tool.readOnly)).toStrictEqual([
                'bench_status',
                'usb_job',
                'switch_remote_status',
                'switch_screen',
                'switch_bench_status',
                'switch_bench_titles',
            ]);
            expect(named((tool) => tool.destructive === true)).toStrictEqual(['switch_bench_reboot']);
            expect(switchLinkTools.length).toBe(14);
        });

        await it('answer a refusal with its class and its reason', async () => {
            await inHome(async (home) => {
                const cases: [string, object, RegExp][] = [
                    [
                        'switch_input',
                        { host: '127.0.0.1', click: ['peek'] },
                        /^SwitchRemoteError: unknown button/,
                    ],
                    ['switch_screen', {}, /^SwitchRemoteError: .*pass host once/],
                    [
                        'switch_bench_export',
                        { host: '127.0.0.1', title_id: 'bad', folder: home },
                        /^BenchChannelError: not a title id/,
                    ],
                    ['switch_bench_status', { host: '127.0.0.1' }, /^BenchChannelError: no bench key/],
                    ['bench_command', { action: 'boot', id: 'a b' }, /^BenchControlError: boot needs an id/],
                    ['switch_usb_install', { paths: ['x.nsp'] }, /^SphairaError: paths must be absolute/],
                    ['usb_job', { job: '../x' }, /no such job/],
                ];
                for (const [name, args, reason] of cases) {
                    const answer = await call(name, args);
                    expect(answer.failed).toBe(true);
                    expect(answer.text).toMatch(reason);
                }
            });
        });

        await it('plan an export without a console', async () => {
            await inHome(async (home) => {
                const plan = await call('switch_usb_export', {
                    folder: home,
                    wait_seconds: 5,
                    dry_run: true,
                });
                expect(JSON.parse(plan.text)).toStrictEqual({
                    kind: 'export',
                    folder: home,
                    library: [],
                    wait_seconds: 5,
                    dry_run: true,
                });
                expect(JSON.parse((await call('usb_job', {})).text)).toStrictEqual({ jobs: [] });
            });
        });

        await it('have a worker for their background jobs', async () => {
            expect(typeof WORKERS['sphaira-usb']).toBe('function');
        });
    });
};
