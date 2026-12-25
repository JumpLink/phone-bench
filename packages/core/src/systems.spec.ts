import { describe, expect, it } from '@gjsify/unit';

import { _, inEnglish, setCoreTranslator } from './i18n.js';
import {
    MAX_URL_LENGTH,
    PHONE_MODELS,
    backupGaps,
    checkSteps,
    firstBootloaderStep,
    cleanText,
    evidenceFor,
    installConfirmation,
    matchAgain,
    matchPhone,
    offerOf,
    planInstall,
    rememberPhone,
    reportText,
    reportTitle,
    reportUrl,
    requireConfirmation,
    requireReady,
    sortOffers,
    uniqueKind,
} from './systems/index.js';
import type {
    Feedback,
    InstallRecord,
    InstallStep,
    PhoneFacts,
    PhoneModel,
    Release,
    SystemProvider,
    TestedInstall,
} from './systems/index.js';

const model: PhoneModel = {
    codename: 'fajita',
    vendor: 'OnePlus',
    name: '6T',
    aliases: ['OnePlus6T', 'oneplus-fajita'],
};
const other: PhoneModel = { codename: 'enchilada', vendor: 'OnePlus', name: '6', aliases: ['OnePlus6'] };

const release: Release = {
    system: 'nura',
    codename: 'fajita',
    version: 'v26.12',
    channel: 'stable',
    date: '2026-12-13',
    files: [
        {
            role: 'boot',
            name: 'boot.img',
            url: 'https://example.org/boot.img',
            size: 10,
            check: { kind: 'sha256', sha256: 'a'.repeat(64) },
        },
    ],
};
const flashBoot: InstallStep = { kind: 'flash', partition: 'boot', file: 'boot' };

const provider = (steps: readonly InstallStep[] = [flashBoot], releases = [release]): SystemProvider => ({
    info: {
        id: 'nura',
        name: 'Nura',
        family: 'linux',
        summary: () => '',
        homepage: 'https://example.org',
        guide: 'https://example.org/guide',
    },
    supports: () => true,
    support: () => 'automatic',
    url: () => 'https://example.org/fajita',
    notes: () => [],
    sources: () => [],
    releases: () => releases,
    steps: () => steps,
});

const facts: PhoneFacts = { link: 'fastboot', names: ['fajita'], unlocked: true };
const match = matchPhone(facts, [model, other]);

const record: InstallRecord = {
    planId: '0123456789',
    system: 'nura',
    codename: 'fajita',
    version: 'v26.12',
    channel: 'stable',
    startedAt: '2026-12-24T17:00:00Z',
    result: 'failed',
    failedStep: 1,
    steps: [{ text: 'Write boot', result: 'failed', seconds: 1.4 }],
    error: "serial ABCD1234: cannot open '/home/anna/x.img', 192.168.1.5, aa:bb:cc:dd:ee:ff, 356938035643809",
    tools: { fastboot: '37.0.3' },
};
const feedback: Feedback = { outcome: 'failed', checks: { starts: false }, comment: 'mail me@example.org' };

export default async () => {
    await describe('the model of a phone', async () => {
        await it('is found by any of its names, however they are written', async () => {
            for (const name of ['fajita', 'OnePlus6T', 'oneplus_6t', 'ONEPLUS-FAJITA']) {
                expect(matchPhone({ names: [name] }, [model, other]).kind).toBe('exact');
            }
        });
        await it('is ambiguous when two names disagree', async () => {
            expect(matchPhone({ names: ['fajita', 'enchilada'] }, [model, other]).kind).toBe('ambiguous');
        });
        await it('is unknown when only the chip answers', async () => {
            const chip: PhoneModel = { ...model, aliases: ['sdm845'] };
            expect(matchPhone({ names: ['sdm845', ''] }, [chip]).kind).toBe('unknown');
        });
    });

    await describe('a phone that comes back in its bootloader', async () => {
        const sony: PhoneModel = { codename: 'apollo', vendor: 'Sony', name: 'XZ2 Compact', aliases: [] };
        const mi: PhoneModel = { codename: 'apollon', vendor: 'Xiaomi', name: '10T', aliases: ['apollo'] };
        const models = [model, other, sony, mi];
        const adb: PhoneFacts = { link: 'adb', names: ['fajita'], serial: 'a1b2c3d4' };
        const chip: PhoneFacts = { link: 'fastboot', names: ['sdm845', 'Android'], serial: 'a1b2c3d4' };
        const known = (before: PhoneFacts = adb) =>
            rememberPhone(matchPhone(before, models), before, ['1-2', '2-2']);
        const kind = (
            now: Partial<PhoneFacts> = {},
            before: PhoneFacts | undefined = adb,
            place: { port?: string; serials?: string[] } = {},
        ) =>
            matchAgain(
                known(before),
                {
                    facts: { ...chip, ...now },
                    port: '1-2',
                    serials: [now.serial ?? 'a1b2c3d4', 'x'],
                    ...place,
                },
                models,
            ).kind;

        await it('keeps the model it named over adb', async () => {
            const same = matchAgain(known(), { facts: chip, port: '2-2', serials: ['a1b2c3d4'] }, models);
            expect(same).toStrictEqual({ kind: 'exact', model });
            expect(kind({}, { ...adb, link: 'recovery' })).toBe('exact');
            expect(kind({}, { ...adb, link: 'sideload' })).toBe('exact');
            expect(kind({ link: 'fastbootd' })).toBe('exact');
        });
        await it('needs that history, from its own system', async () => {
            const facts = { facts: chip, port: '1-2', serials: ['a1b2c3d4'] };
            expect(matchAgain(undefined, facts, models).kind).toBe('unknown');
            expect(known({ ...adb, names: ['sdm845'] })).toBe(undefined);
            expect(kind({}, { ...adb, link: 'fastboot' })).toBe('unknown');
            expect(kind({ link: 'usb' })).toBe('unknown');
        });
        await it('needs the same serial, a real one that nothing else has', async () => {
            expect(kind({ serial: 'other123' })).toBe('unknown');
            expect(kind({ serial: undefined })).toBe('unknown');
            for (const serial of ['', '0123456789ABCDEF', '00000000', 'ffff', 'unknown', 'UNKNOWN']) {
                expect(kind({ serial }, { ...adb, serial })).toBe('unknown');
            }
            expect(kind({}, { link: 'adb', names: ['fajita'] })).toBe('unknown');
            expect(kind({}, adb, { serials: ['a1b2c3d4', 'A1B2C3D4'] })).toBe('unknown');
        });
        await it('needs the same port', async () => {
            expect(kind({}, adb, { port: '1-3' })).toBe('unknown');
        });
        await it('must not contradict itself', async () => {
            const wrong = matchAgain(
                known(),
                { facts: { ...chip, names: ['enchilada'] }, port: '1-2', serials: ['a1b2c3d4'] },
                models,
            );
            expect(wrong).toStrictEqual({ kind: 'exact', model: other });
            // One name of the right model does not excuse one of another.
            expect(kind({ names: ['fajita', 'enchilada'] })).toBe('ambiguous');
            expect(kind({ names: ['beryllium'] })).toBe('unknown');
            expect(kind({ names: ['sdm845', 'beryllium'] })).toBe('unknown');
            expect(kind({ names: ['apollo'] })).toBe('ambiguous');
            expect(kind({ names: [] })).toBe('unknown');
        });
        await it('may give a name that two makers use, if one is the known model', async () => {
            const before: PhoneFacts = { ...adb, names: ['apollon'], manufacturer: 'Xiaomi' };
            expect(kind({ names: ['apollo'] })).toBe('ambiguous');
            expect(kind({ names: ['apollo'] }, before)).toBe('exact');
        });
        await it('works for the 6T and the Mi 10T in the real table', async () => {
            const cases = [
                ['fajita', 'OnePlus6T', 'OnePlus', 'sdm845'],
                ['enchilada', 'OnePlus6', 'OnePlus', 'sdm845'],
                ['apollon', 'apollon', 'Xiaomi', 'apollo'],
            ] as const;
            for (const [codename, device, manufacturer, product] of cases) {
                const before: PhoneFacts = { ...adb, names: [device], manufacturer };
                const now = { facts: { ...chip, names: [product] }, port: '1-2', serials: ['a1b2c3d4'] };
                const first = rememberPhone(matchPhone(before, PHONE_MODELS), before, ['1-2']);
                const match = matchAgain(first, now, PHONE_MODELS);
                expect(match.kind === 'exact' ? match.model.codename : match.kind).toBe(codename);
                expect(matchPhone(now.facts, PHONE_MODELS).kind === 'exact').toBe(false);
            }
        });
        await it('may be the install screen this run has started, on the same port', async () => {
            const names = ['OnePlus Technology 6T'];
            const screen: PhoneFacts = { link: 'fastboot', names, serial: '6.18', installScreen: 'denial' };
            const at = (now: Partial<PhoneFacts>, more: object = {}, before = known()) =>
                matchAgain(
                    before,
                    {
                        facts: { ...screen, ...now },
                        port: '1-2',
                        serials: ['6.18'],
                        startedScreen: 'denial',
                        ...more,
                    },
                    models,
                ).kind;
            expect(at({})).toBe('exact');
            expect(at({ names: [] })).toBe('exact');
            expect(at({}, {}, known({ ...adb, link: 'fastboot' }))).toBe('exact');
            expect(at({}, { startedScreen: undefined })).toBe('unknown');
            expect(at({}, { startedScreen: 'nura' })).toBe('unknown');
            expect(at({ installScreen: undefined })).toBe('unknown');
            expect(at({}, { port: '1-3' })).toBe('unknown');
            expect(at({ names: ['apollo'] })).toBe('ambiguous');
            const nobody = { facts: screen, port: '1-2', serials: [], startedScreen: 'denial' as const };
            expect(matchAgain(undefined, nobody, models).kind).toBe('unknown');
        });
    });

    await describe('an install plan', async () => {
        await it('restarts a phone that runs its system into the bootloader first', async () => {
            const check: InstallStep = { kind: 'person', text: () => 'Check the version' };
            const wait: InstallStep = { kind: 'person', text: () => 'Hold the key', until: 'fastboot' };
            const kinds = (steps: InstallStep[], link: PhoneFacts['link']) =>
                planInstall(provider(steps), model, release, { ...facts, link }).steps.map(
                    ({ kind }) => kind,
                );
            expect(kinds([check, flashBoot], 'adb')).toStrictEqual(['person', 'reboot', 'flash']);
            expect(kinds([flashBoot], 'recovery')).toStrictEqual(['reboot', 'flash']);
            expect(kinds([check, flashBoot], 'fastboot')).toStrictEqual(['person', 'flash']);
            expect(kinds([wait, flashBoot], 'adb')).toStrictEqual(['person', 'flash']);
            expect(kinds([{ kind: 'reboot', to: 'bootloader' }, flashBoot], 'adb')).toStrictEqual([
                'reboot',
                'flash',
            ]);
            expect(firstBootloaderStep([check])).toBe(-1);
        });
        await it('refuses what could break a phone for good', async () => {
            const bad = [
                { kind: 'flash', partition: 'modemst1', file: 'boot' },
                { kind: 'flash', partition: 'xbl', file: 'boot' },
                { kind: 'erase', partition: 'persist' },
                { kind: 'flash', partition: 'boot', file: 'missing' },
            ] as unknown as InstallStep[];
            for (const step of bad) expect(() => checkSteps(release, [step])).toThrow();
            expect(() => checkSteps(release, [])).toThrow();
            expect(() => checkSteps(release, [flashBoot])).not.toThrow();
        });
        await it('refuses a file over http, without a checksum or outside its folder', async () => {
            const [file] = release.files;
            const broken = [
                { ...file!, url: 'http://example.org/boot.img' },
                { ...file!, check: { kind: 'sha256' as const, sha256: 'abc' } },
                { ...file!, name: '../boot.img' },
                { ...file!, unpack: { kind: 'zip' as const, member: '../../x' } },
            ];
            for (const one of broken) {
                expect(() => checkSteps({ ...release, files: [one] }, [flashBoot])).toThrow();
            }
        });
        await it('changes its confirmation with the release and the steps', async () => {
            const plan = planInstall(provider(), model, release, facts);
            const newer = planInstall(provider(), model, { ...release, version: 'edge' }, facts);
            const longer = planInstall(
                provider([{ kind: 'erase', partition: 'dtbo' }, flashBoot]),
                model,
                release,
                facts,
            );
            expect(new Set([plan.id, newer.id, longer.id]).size).toBe(3);
            expect(plan.downloadBytes).toBe(10);
            expect(() => requireConfirmation(plan, '1-2', installConfirmation(plan, '1-2'))).not.toThrow();
            expect(() => requireConfirmation(plan, '1-2', installConfirmation(newer, '1-2'))).toThrow();
            expect(() => requireConfirmation(plan, '1-2', installConfirmation(plan, '1-7'))).toThrow();
            expect(() => requireConfirmation(plan, '1-2', undefined)).toThrow();
        });
        await it('counts an archive with two images once', async () => {
            const [file] = release.files;
            const files = [file!, { ...file!, role: 'dtbo' }];
            expect(planInstall(provider(), model, { ...release, files }, facts).downloadBytes).toBe(10);
        });
        await it('does not claim that nothing was written: it is asked again during a run', async () => {
            const plan = planInstall(provider(), model, release, facts);
            let message = '';
            try {
                requireReady(plan, { kind: 'exact', model: other }, facts);
            } catch (error) {
                message = (error as Error).message;
            }
            expect(message).toContain('not a OnePlus 6T');
            expect(message.includes('nothing was written')).toBe(false);
        });
        await it('refuses a release of another phone', async () => {
            expect(() => planInstall(provider(), other, release, facts)).toThrow();
        });
        await it('only runs on the right, unlocked and charged phone', async () => {
            const plan = planInstall(provider(), model, release, facts);
            expect(() => requireReady(plan, match, facts)).not.toThrow();
            expect(() => requireReady(plan, match, { ...facts, unlocked: false })).toThrow();
            expect(() => requireReady(plan, match, { ...facts, link: 'adb', unlocked: false })).toThrow();
            expect(() =>
                requireReady(plan, match, { ...facts, link: 'adb', unlocked: undefined }),
            ).not.toThrow();
            expect(() => requireReady(plan, match, { ...facts, unlocked: undefined })).toThrow();
            expect(() => requireReady(plan, match, { ...facts, batteryOk: false })).toThrow();
            expect(() => requireReady(plan, { kind: 'exact', model: other }, facts)).toThrow();
            expect(() => requireReady(plan, { kind: 'unknown', names: [] }, facts)).toThrow();
        });
    });

    await describe('the evidence', async () => {
        const entry = (result: 'worked' | 'failed'): TestedInstall => ({
            system: 'nura',
            codename: 'fajita',
            version: 'v26.12',
            date: '2026-12-24',
            result,
        });
        await it('is untested until somebody reports this very phone', async () => {
            expect(evidenceFor('nura', 'enchilada', [entry('worked')]).kind).toBe('untested');
            expect(evidenceFor('nura', 'fajita', [entry('worked')]).kind).toBe('worked');
            expect(evidenceFor('nura', 'fajita', [entry('failed')]).kind).toBe('failed');
            expect(evidenceFor('nura', 'fajita', [entry('worked'), entry('failed')]).kind).toBe('mixed');
        });
        await it('puts tested and automatic offers first', async () => {
            const plain = offerOf(provider(), model, new Map());
            const guided = offerOf(provider([flashBoot], []), model, new Map());
            const tested = { ...guided, evidence: { kind: 'worked' as const, reports: [entry('worked')] } };
            expect(guided.support).toBe('guided');
            expect(sortOffers([guided, plain, tested])).toStrictEqual([tested, plain, guided]);
        });
    });

    await describe('the report', async () => {
        await it('names no person and no single phone', async () => {
            const text = reportText(record, feedback, ['ABCD1234']);
            for (const secret of [
                'ABCD1234',
                'anna',
                '192.168',
                'aa:bb',
                '356938035643809',
                'me@example.org',
            ]) {
                expect(text.includes(secret)).toBe(false);
            }
            expect(text).toContain('Write boot: failed (1 s)');
            expect(text).toContain('"result":"failed"');
            expect(reportTitle(record, feedback)).toBe('Install report: nura on fajita: failed');
        });
        await it('is English, whatever the person reads', async () => {
            setCoreTranslator({ gettext: () => 'übersetzt', ngettext: () => 'übersetzt' });
            try {
                const english = inEnglish(() => _('Restart into the bootloader'));
                expect([english, _('Restart into the bootloader')]).toStrictEqual([
                    'Restart into the bootloader',
                    'übersetzt',
                ]);
                const steps = [{ text: 'übersetzt', english, result: 'done' as const, seconds: 1 }];
                const text = reportText({ ...record, steps }, feedback);
                expect(text).toContain('1. Restart into the bootloader: done (1 s)');
                expect(text.includes('übersetzt')).toBe(false);
            } finally {
                setCoreTranslator(null);
            }
        });
        await it('fits into an address, whatever the comment holds', async () => {
            const text = reportText(record, { ...feedback, comment: 'ü😀 '.repeat(5000) });
            const url = reportUrl('title', text);
            expect(url.length <= MAX_URL_LENGTH).toBe(true);
            expect(decodeURIComponent(url)).toContain('shortened');
            expect(cleanText('nothing to hide')).toBe('nothing to hide');
        });
    });

    await describe('the data that exists only in one phone', async () => {
        await it('is known by the partition names of many chips', async () => {
            const names = {
                radio: 'modemst1 fsg mdm1m9kefs1 mdm1m9kefsc efs sec_efs modem_userdata nvram nvdata protect1 l_fixnv1 modemnvm_factory oem_stanvbk oppodycnvbk',
                calibration: 'persist persistbak ddr mdmddr',
                identity: 'devinfo proinfo oeminfo utagsBackup secdata',
            };
            for (const [kind, list] of Object.entries(names)) {
                for (const name of list.split(' '))
                    expect(`${name} ${uniqueKind(name)}`).toBe(`${name} ${kind}`);
            }
            for (const name of ['boot', 'super', 'userdata', 'metadata', 'modem', 'misc', 'frp', 'abl']) {
                expect(uniqueKind(name)).toBe(undefined);
            }
        });
        await it('is not complete without the radio', async () => {
            const part = { bytes: 1024, sha256: '', changing: false };
            const parts = [
                { ...part, partition: 'modemst1', kind: 'radio' as const, empty: true },
                { ...part, partition: 'persist', kind: 'calibration' as const, empty: false },
            ];
            const [gap, ...more] = backupGaps({ parts, failed: [] });
            expect(gap).toContain('IMEI');
            expect(more.length).toBe(0);
        });
        await it('is a warning of a plan until there is a backup', async () => {
            const warned = (backedUp?: boolean): boolean =>
                planInstall(provider(), model, release, {
                    link: 'fastboot',
                    names: [],
                    ...(backedUp !== undefined && { backedUp }),
                }).warnings.some((text) => text.includes('IMEI'));
            expect([warned(), warned(true)]).toStrictEqual([true, false]);
        });
    });
};
