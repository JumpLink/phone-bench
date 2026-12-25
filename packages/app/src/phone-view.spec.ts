import { describe, expect, it } from '@gjsify/unit';

import type { InstallPlan, PhoneFacts, PhoneModel, Release } from '@phone-bench/core';
import { matchPhone } from '@phone-bench/core';

import { DEMO_MODELS, demoSystems } from './demo-systems.js';
import {
    androidCanName,
    installProblem,
    lastRun,
    nextStep,
    phoneLine,
    phoneProblem,
    phoneView,
    searchModels,
} from './phone-view.js';
import { releaseGroups } from './release-choice.js';
import type { DetectedPhone, StoredRecord } from './systems-api.js';

const FAJITA = DEMO_MODELS[0] as PhoneModel;

function phone(facts: Partial<PhoneFacts>, problem?: string): DetectedPhone {
    const whole: PhoneFacts = { link: 'fastboot', names: ['fajita'], unlocked: true, ...facts };
    return {
        port: '1-1',
        facts: whole,
        match: matchPhone(whole, DEMO_MODELS),
        ...(problem !== undefined && { problem }),
    };
}

async function planFor(facts: PhoneFacts): Promise<InstallPlan> {
    const backend = demoSystems(0);
    const { offers } = await backend.offers(FAJITA);
    const release = offers.find(({ system }) => system.id === 'lineageos')?.releases[0] as Release;
    return backend.plan(FAJITA, release, facts);
}

export default async () => {
    await describe('the page of a phone', async () => {
        await it('follows how sure the bench is', async () => {
            expect(phoneView(phone({})).kind).toBe('known');
            expect(phoneView(phone({ names: ['nothing'] })).kind).toBe('unknown');
            expect(phoneView(phone({ names: ['fajita', 'sargo'] })).kind).toBe('choose');
        });

        await it('shows a problem first, and keeps a model that is certain', async () => {
            const view = phoneView(phone({}, 'no permission'));
            expect(view.kind).toBe('blocked');
            expect(view.kind === 'blocked' && view.model?.codename).toBe('fajita');
            expect(phoneView(phone({ names: [] }, 'no permission')).kind).toBe('blocked');
        });

        await it('names the phone in the sidebar', async () => {
            expect(phoneLine(phone({})).title).toBe('OnePlus 6T');
            expect(phoneLine(phone({ names: ['x'], manufacturer: 'A', model: 'B' })).title).toBe('A B');
            expect(phoneLine(phone({ names: ['x'] })).title).toBe('Unknown phone');
        });

        await it('has one step that comes next', async () => {
            const apollon = DEMO_MODELS.find(({ codename }) => codename === 'apollon') as PhoneModel;
            const locked = { link: 'adb' as const, names: ['apollo'], serial: 'S1', unlocked: false };
            expect(nextStep(apollon, locked)).toBe('unlock');
            expect(nextStep(apollon, { ...locked, unlocked: true })).toBe('choose');
            // The bench has no unlock for this one, and none for a phone without a serial.
            expect(nextStep(FAJITA, locked)).toBe('choose');
            expect(nextStep(apollon, { link: 'adb', names: [], unlocked: false })).toBe('choose');
        });

        await it('remembers the last install that ran to its end', async () => {
            const run = (id: string, serial: string, result: 'done' | 'failed'): StoredRecord => ({
                id,
                secrets: [serial],
                record: {
                    planId: '',
                    system: 'lineageos',
                    codename: 'fajita',
                    version: '1',
                    channel: 'stable',
                    startedAt: '',
                    result,
                    steps: [],
                    tools: {},
                },
            });
            const records = [run('a', 'S1', 'failed'), run('b', 'S2', 'done'), run('c', 'S1', 'done')];
            const facts: PhoneFacts = { link: 'adb', names: [] };
            expect(lastRun(records, { ...facts, serial: 'S1' })?.id).toBe('c');
            expect(lastRun(records, { ...facts, serial: 'S3' })).toBe(undefined);
            expect(lastRun(records, facts)).toBe(undefined);
        });

        await it('sends a person to Android for the name, never to the bootloader', async () => {
            // The OnePlus 6 and 6T both answer the chip.
            expect(phoneView(phone({ names: ['sdm845'] })).kind).toBe('unknown');
            expect(androidCanName('fastboot')).toBe(true);
            expect(androidCanName('usb')).toBe(true);
            expect(androidCanName('adb')).toBe(false);
        });
    });

    await describe('the way to an install', async () => {
        await it('is closed without the right phone', async () => {
            expect(phoneProblem(FAJITA, phone({}))).toBe(undefined);
            for (const other of [
                undefined,
                phone({}, 'no permission'),
                phone({ names: ['nothing'] }),
                phone({ names: ['fajita', 'sargo'] }),
                phone({ names: ['sargo'] }),
            ]) {
                expect(typeof phoneProblem(FAJITA, other)).toBe('string');
            }
        });

        await it('is open for a running phone: the plan restarts it', async () => {
            const running = phone({ link: 'adb', unlocked: undefined });
            const plan = await planFor(running.facts);
            expect(JSON.stringify(plan.steps[0])).toBe('{"kind":"reboot","to":"bootloader"}');
            expect(installProblem(plan, running)).toBe(undefined);
        });

        await it('is closed for a locked phone, an empty battery and a bootloader that does not say', async () => {
            const plan = await planFor(phone({}).facts);
            expect(installProblem(plan, phone({}))).toBe(undefined);
            expect(installProblem(plan, phone({ link: 'adb', unlocked: undefined }))).toBe(undefined);
            for (const facts of [
                { unlocked: false },
                { link: 'adb', unlocked: false },
                { batteryOk: false },
                { unlocked: undefined },
            ] as const) {
                expect(typeof installProblem(plan, phone(facts))).toBe('string');
            }
            expect(installProblem(plan, phone({}), { problem: 'no power' })).toBe('No power.');
        });
    });

    await describe('the search', async () => {
        await it('finds a phone by its words, its codename and its other names', async () => {
            const names = (query: string): string[] =>
                searchModels(DEMO_MODELS, query).map(({ codename }) => codename);
            expect(names('pixel 3a').join()).toBe('sargo,bonito');
            expect(names('one plus 6T').join()).toBe('fajita');
            expect(names('FAJITA').join()).toBe('fajita');
            expect(names('apollo').join()).toBe('apollon');
            expect(names('zzz').length).toBe(0);
            expect(names(' ').length).toBe(DEMO_MODELS.length);
        });
    });

    await describe('the choice of a release', async () => {
        await it('puts the variants of a release together and keeps the order', async () => {
            const { offers } = await demoSystems(0).offers(FAJITA);
            const groups = releaseGroups(offers.find(({ system }) => system.id === 'mobian')?.releases ?? []);
            expect(
                groups.map(({ releases }) => releases.map(({ variant }) => variant).join()).join(';'),
            ).toBe('phosh,plasma-mobile;phosh');
        });
    });
};
