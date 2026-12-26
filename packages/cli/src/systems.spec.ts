// The system commands and tools: their texts and flags, without a phone.

import { describe, expect, it } from '@gjsify/unit';
import yargs from 'yargs';

import type {
    PortStateRecord,
    OffersRecord,
    PlanRecord,
    ReportRecord,
    RunRecord,
    TryRecord,
} from '@phone-bench/host';

import {
    offersText,
    phonesText,
    portStateText,
    planText,
    sharedPartitionText,
    wayBackText,
    reportRecordText,
    runText,
    systemCommands,
    tryText,
    zipText,
} from './commands/systems.js';
import { WORKERS } from './commands/job.js';
import { TOOLS } from './mcp/tools/index.js';
import type { Tool } from './mcp/tool.js';

const evidence = { kind: 'untested', name: 'Not tested yet', hint: 'Nobody has reported a run.' } as const;

const plan: PlanRecord = {
    dry_run: true,
    plan_id: '0123456789',
    port: '1-2',
    phone: 'OnePlus 6T',
    codename: 'fajita',
    system: 'mobian',
    version: '2026.12',
    channel: 'stable',
    variant: 'phosh',
    date: '2026-12-01',
    evidence,
    steps: ['Write boot', 'Restart'],
    erases: ['Everything on the phone.'],
    warnings: ['Back up first.'],
    download_bytes: 2_000_000,
    confirm: 'INSTALL mobian ON fajita AT 1-2 0123456789',
};

const parses = async (line: string[]): Promise<boolean> => {
    try {
        await yargs(line)
            .command(systemCommands.map((one) => ({ ...one, handler: () => undefined })))
            .strict()
            .exitProcess(false)
            .fail((message, error) => {
                throw error ?? new Error(message);
            })
            .parseAsync();
        return true;
    } catch {
        return false;
    }
};

export default async () => {
    await describe('the system commands', async () => {
        await it('take their flags and refuse others', async () => {
            expect(await parses(['system-offers', 'fajita', '--refresh', '--json'])).toBe(true);
            expect(await parses(['system-install', 'mobian', '--dry-run', '--port', '1-2'])).toBe(true);
            expect(await parses(['system-install', 'mobian', '--yes'])).toBe(false);
            expect(await parses(['system-install'])).toBe(false);
            expect(await parses(['system-report', '--outcome', 'worked', '--comment', 'fine'])).toBe(true);
            expect(await parses(['system-try', 'my.img', '--seconds', '30'])).toBe(true);
            expect(await parses(['system-try', '--log'])).toBe(true);
            expect(await parses(['system-capture', '--ssh', 'phone', '--codename', 'fajita'])).toBe(true);
            expect(await parses(['system-port-state', 'a', 'b', '--json'])).toBe(true);
            expect(await parses(['system-try', 'my.img', '--yes'])).toBe(false);
            expect(
                await parses(['system-zip', 'my.zip', '--sha256', 'a', '--recovery', 'r.img', '--stay']),
            ).toBe(true);
            expect(await parses(['system-zip'])).toBe(false);
            expect(await parses(['system-zip', 'my.zip', '--yes'])).toBe(false);
            expect(await parses(['system-update-android', 'l.zip', '--boot', 'b.img'])).toBe(true);
            expect(await parses(['system-update-android'])).toBe(false);
            expect(await parses(['system-shared-folders'])).toBe(true);
            expect(
                await parses(['system-shared-folders', '--folders', 'music,videos', '--rom', 'l.zip']),
            ).toBe(true);
            expect(await parses(['system-shared-folders', '--yes'])).toBe(false);
            expect(await parses(['system-shared-partition', '--size', '20G'])).toBe(true);
            expect(await parses(['system-shared-partition', '--undo'])).toBe(true);
            expect(await parses(['system-shared-partition', '--size', '20G', '--dry-run'])).toBe(true);
            expect(await parses(['system-shared-partition', '--undo', '--dry-run'])).toBe(true);
            expect(await parses(['system-shared-partition', '--yes'])).toBe(false);
            expect(await parses(['system-report'])).toBe(false);
            expect(await parses(['system-report', '--outcome', 'great'])).toBe(false);
        });

        await it('print the room for the shared folders, but not beside such a partition', async () => {
            const record = (more: { readonly largestShared?: number }) => ({
                changed: false as const,
                port: '1-2',
                codename: 'apollon',
                sectorSize: 4096,
                partitions: [{ number: 1, name: 'persist', first: 6, last: 7, bytes: 8192 }],
                room: { bytes: 30 * 2 ** 30, used: 2 ** 30, ...more },
                problems: [],
                notes: [],
            });
            const text = sharedPartitionText(record({ largestShared: 5 * 2 ** 30 }));
            for (const part of ['8 KiB', 'Linux has 30.0 GiB', 'up to 5.0 GiB']) expect(text).toContain(part);
            expect(sharedPartitionText(record({})).includes('up to')).toBe(false);
        });

        await it('print the way back without a change', async () => {
            const linux = { number: 35, name: 'linux', first: 6, last: 7, bytes: 8 * 2 ** 30 };
            const text = wayBackText({
                changed: false,
                port: '1-2',
                codename: 'apollon',
                linux,
                linuxNow: { bytes: 6 * 2 ** 30, used: 2 ** 30, blockSize: 4096 },
                brokeOff: false,
                consequences: ['ALL FILES ARE LOST'],
                notes: ['nothing was changed'],
            });
            for (const part of ['8.0 GiB', 'ARE LOST', 'nothing was changed']) expect(text).toContain(part);
        });

        await it('print the plan with its evidence, warnings and confirmation', async () => {
            const text = planText(plan);
            for (const part of [
                'Not tested yet. Nobody has reported a run.',
                '1. Write boot',
                'Everything on the phone.',
                'Back up first.',
                'Confirmation: INSTALL mobian ON fajita AT 1-2 0123456789',
            ]) {
                expect(text).toContain(part);
            }
            expect(text.includes('cannot start')).toBe(false);
            expect(planText({ ...plan, blocked: 'it is locked' })).toContain(
                'This cannot start now: it is locked',
            );
        });

        await it('print phones, offers, runs and reports for a person', async () => {
            expect(phonesText({ phones: [] })).toContain('no phone');
            const phones = phonesText({
                phones: [
                    {
                        port: '1-2',
                        phone: 'unknown model',
                        match: 'unknown',
                        link: 'fastboot',
                        names: ['sdm845'],
                        unlocked: false,
                        problem: 'plug it in again',
                        backed_up: false,
                    },
                ],
            });
            for (const part of ['1-2', 'sdm845', 'is locked', 'plug it in again']) {
                expect(phones).toContain(part);
            }
            const offers: OffersRecord = {
                phone: 'OnePlus 6T',
                codename: 'fajita',
                offers: [
                    {
                        system: 'ubuntu-touch',
                        name: 'Ubuntu Touch',
                        summary: 'Linux',
                        support: 'guided',
                        evidence,
                        notes: [],
                        url: 'https://example.org/device',
                        installer: { name: 'Installer', url: 'https://example.org/installer' },
                        releases: [],
                    },
                ],
                problems: [{ system: 'nura', error: 'HTTP 500' }],
            };
            const text = offersText(offers);
            for (const part of ['Not tested yet', 'https://example.org/installer', 'nura', 'HTTP 500']) {
                expect(text).toContain(part);
            }
            const run = {
                notes: ['Run without a look at the signature.'],
                record_id: 'r1',
                steps: [{ text: 'Write boot', result: 'failed', seconds: 1.2 }],
                error: 'no space',
                next: 'Report it.',
            } as unknown as RunRecord;
            expect(runText(run)).toContain(
                '1. Write boot: failed (1 s)\nno space\nRun without a look at the signature.\nReport it.\nRecord: r1',
            );
            const tried: TryRecord = {
                dry_run: false,
                try_id: 't1',
                codename: 'fajita',
                capture_id: 'c1',
                image: 'my.img',
                sha256: '',
                result: 'came back',
                seconds: 60,
                usb: [{ seconds: 2 }, { seconds: 30.5, id: '18d1:4ee7', product: 'Phone' }],
                findings: [],
                logs: ['/tries/t1/console-ramoops-0.txt'],
                notes: ['A note.'],
                path: '/tries/t1',
            };
            expect(tryText(tried)).toBe(
                [
                    'Result: came back',
                    '   2.0 s  left the USB port',
                    '  30.5 s  18d1:4ee7  Phone',
                    'Kept log: /tries/t1/console-ramoops-0.txt',
                    'A note.',
                    'Folder: /tries/t1',
                ].join('\n'),
            );
            const zip = zipText({
                dry_run: false,
                codename: 'fajita',
                file: 'my.zip',
                sha256: 'a',
                checked: false,
                lines: ['done'],
                notes: ['Nothing vouched for it.'],
            });
            expect(zip).toBe('  done\nmy.zip is installed.\nNothing vouched for it.');
            const report: ReportRecord = {
                record_id: 'r1',
                title: 't',
                text: 'the report',
                url: 'https://github.com/x',
                sent: false,
            };
            expect(reportRecordText(report)).toContain('Nothing was sent.');
        });
    });

    await describe('the state of a port', async () => {
        const record: PortStateRecord = {
            codename: 'fajita',
            linux: { capture_id: 'l1', system: 'Mobian' },
            android: { capture_id: 'a1', system: 'LineageOS' },
            items: [
                {
                    purpose: 'touch',
                    name: 'maker,touch',
                    place: 'i2c@a80000/38',
                    state: 'driven',
                    linux: { name: 'syna,rmi4', driver: 'rmi4_i2c' },
                    matched_by: 'address',
                },
                { purpose: 'sensors', name: 'bmi160', state: 'unsure', why: 'behind a processor' },
            ],
            counts: { driven: 1, 'no driver': 0, disabled: 0, absent: 0, unsure: 1 },
            firmware: [],
            stopped: [{ name: 'adsp', state: 'offline', firmware: 'adsp.mbn' }],
            log_is_cut: false,
        };
        await it('tells a list that is empty from one that nobody could read', async () => {
            const text = portStateText(record);
            for (const part of [
                '+ maker,touch (i2c@a80000/38): a driver took it; rmi4_i2c; Linux calls it syna,rmi4',
                '? bmi160: not sure',
                'waits for another one\n  ? not known',
                'at the first try\n  + none',
                '! adsp: offline  adsp.mbn',
                'does not mean that it works',
            ]) {
                expect(text).toContain(part);
            }
        });
    });

    await describe('the system tools', async () => {
        const own = TOOLS.filter((tool) => tool.name.startsWith('system_'));
        const names = (keep: (tool: Tool) => boolean) => own.filter(keep).map((tool) => tool.name);
        await it('only write where they say so', async () => {
            expect(names((tool) => !tool.readOnly)).toStrictEqual([
                'system_backup',
                'system_capture',
                'system_files',
                'system_boot_for_recovery',
                'system_try',
                'system_zip',
                'system_change_shared_partition',
                'system_share_folders',
                'system_update_android',
                'system_install',
                'system_continue',
            ]);
            expect(names((tool) => tool.destructive === true)).toStrictEqual([
                'system_try',
                'system_zip',
                'system_change_shared_partition',
                'system_share_folders',
                'system_update_android',
                'system_install',
            ]);
            expect(names((tool) => tool.readOnly)).toStrictEqual([
                'system_phones',
                'system_hardware',
                'system_port_state',
                'system_compare',
                'system_boot_check',
                'system_shared_folders',
                'system_shared_partition',
                'system_offers',
                'system_plan',
                'system_job',
                'system_report',
            ]);
            expect(typeof WORKERS.system).toBe('function');
            expect(typeof WORKERS['system-zip']).toBe('function');
            expect(typeof WORKERS['system-update-android']).toBe('function');
            expect(typeof WORKERS['system-shared-folders']).toBe('function');
            expect(typeof WORKERS['system-shared-partition']).toBe('function');
        });

        await it('start an image or fetch a log, not both and not neither', async () => {
            const tool = own.find(({ name }) => name === 'system_try');
            for (const args of [{}, { image: 'my.img', log: true }]) {
                let said = '';
                try {
                    await tool?.handler(args);
                } catch (error) {
                    said = (error as Error).message;
                }
                expect(said).toBe('give either image or log');
            }
        });
    });
};
