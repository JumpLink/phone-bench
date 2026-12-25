import { describe, expect, it } from '@gjsify/unit';

import { InstallError, installConfirmation } from '@phone-bench/core';
import type { InstallPlan, PhoneModel, Release, SystemId } from '@phone-bench/core';

import { DEMO_MODELS, demoSystems } from './demo-systems.js';
import { InstallRun, advance, broken, canCancel, downloaded, firstState } from './install-run.js';
import type { RunState } from './install-run.js';
import type { InstallEvent, InstallOptions, StoredRecord, SystemsBackend } from './systems-api.js';

const FAJITA = DEMO_MODELS[0] as PhoneModel;

async function demoPlan(backend: SystemsBackend, system: SystemId): Promise<InstallPlan> {
    const { offers } = await backend.offers(FAJITA);
    const release = offers.find((offer) => offer.system.id === system)?.releases[0] as Release;
    const facts = (await backend.phones())[0]?.facts;
    if (facts === undefined) throw new Error('the demo has no phone');
    return backend.plan(FAJITA, release, facts);
}

/** A backend whose install is `play`. */
const playing = (play: (options: InstallOptions) => Promise<StoredRecord>): SystemsBackend => ({
    ...demoSystems(0),
    install: (_plan, options) => play(options),
});

export default async () => {
    const plan = await demoPlan(demoSystems(0), 'lineageos');
    const after = (...events: InstallEvent[]): RunState =>
        events.reduce((state, event) => advance(plan, state, event), firstState(plan));

    await describe('the state of an install', async () => {
        await it('adds up the downloads of all files', async () => {
            const [first, second] = plan.release.files;
            const start = after();
            expect(downloaded(plan, start)).toBe(0);
            const all = after(
                { kind: 'verify', file: first?.name ?? '' },
                { kind: 'download', file: second?.name ?? '', received: second?.size ?? 0 },
            );
            expect(downloaded(plan, all)).toBe(1);
            expect(downloaded(plan, { ...start, totals: {} })).toBe(undefined);
        });

        await it('knows whether the phone was touched', async () => {
            expect(after({ kind: 'ready' }).phase).toBe('installing');
            expect(after({ kind: 'ready' }).touched).toBe(false);
            expect(after({ kind: 'person', index: 1, text: 'x', waits: true }).touched).toBe(false);
            expect(after({ kind: 'step', index: 0, text: 'x' }).touched).toBe(true);
        });

        await it('asks the person only when the phone cannot answer', async () => {
            expect(after({ kind: 'person', index: 1, text: 'x', waits: true }).person?.asks).toBe(false);
            const asked = after({ kind: 'person', index: 2, text: 'x', waits: false });
            expect(asked.person?.asks).toBe(true);
            expect(advance(plan, asked, { kind: 'step-done', index: 2 }).person).toBe(undefined);
        });

        await it('says nothing was written only when that is true', async () => {
            const error = new Error('x');
            expect(broken(after(), error).phase).toBe('refused');
            expect(broken({ ...after(), cancelAsked: true }, error).phase).toBe('cancelled');
            const wrote = after({ kind: 'ready' }, { kind: 'step', index: 0, text: 'x' });
            expect(broken({ ...wrote, cancelAsked: true }, error).phase).toBe('lost');
            // The step had begun, but the bench refused the phone before it wrote.
            const refused = broken(wrote, new InstallError('locked'));
            expect([refused.phase, refused.touched]).toStrictEqual(['refused', false]);
        });

        await it('can be left while a person checks something before the first write', async () => {
            const check = after({ kind: 'ready' }, { kind: 'person', index: 2, text: 'x', waits: false });
            expect(canCancel(check)).toBe(true);
            expect(canCancel({ ...check, cancelAsked: true })).toBe(false);
            expect(canCancel(advance(plan, check, { kind: 'step', index: 0, text: 'x' }))).toBe(false);
        });
    });

    await describe('a run', async () => {
        await it('passes the confirmation of the plan and ends well', async () => {
            const backend = demoSystems(0);
            const run = new InstallRun(backend, plan, '1-1');
            run.subscribe(({ person }) => {
                if (person?.asks === true) run.personDone(person.index);
            });
            await run.start();
            expect(run.state.phase).toBe('done');
            expect(run.state.steps.every((step) => step === 'done')).toBe(true);
            expect(backend.records()[0]).toBe(run.state.stored);

            let confirm: string | undefined;
            await new InstallRun(
                playing(async (options) => {
                    confirm = options.confirm;
                    throw new Error('x');
                }),
                plan,
                '1-1',
            ).start();
            expect(confirm).toBe(installConfirmation(plan, '1-1'));
        });

        await it('shows the step that failed', async () => {
            const backend = demoSystems(0);
            const run = new InstallRun(backend, await demoPlan(backend, 'mobian'), '1-1');
            await run.start();
            expect(run.state.phase).toBe('failed');
            expect(run.state.steps.join()).toBe('done,done,failed,waiting');
            expect(run.state.touched).toBe(true);
            expect(run.active).toBe(false);
        });

        await it('is cancelled before the first write, and not after it', async () => {
            const run = new InstallRun(demoSystems(0), plan, '1-1');
            const ended = run.start();
            run.cancel();
            await ended;
            expect(run.state.phase).toBe('cancelled');

            let asked: boolean | undefined;
            const late = new InstallRun(
                playing(async ({ onEvent, cancelled }) => {
                    onEvent?.({ kind: 'ready' });
                    onEvent?.({ kind: 'step', index: 0, text: 'x' });
                    late.cancel();
                    asked = cancelled?.();
                    throw new Error('x');
                }),
                plan,
                '1-1',
            );
            await late.start();
            expect(asked).toBe(false);
        });

        await it('takes "done" from the person before or after the backend asks', async () => {
            const order: string[] = [];
            const run: InstallRun = new InstallRun(
                playing(async ({ personDone }) => {
                    run.personDone(2);
                    await personDone?.(2);
                    order.push('before');
                    const waiting = personDone?.(3);
                    run.personDone(3);
                    await waiting;
                    order.push('after');
                    throw new Error('x');
                }),
                plan,
                '1-1',
            );
            await run.start();
            expect(order.join()).toBe('before,after');
        });

        await it('tells the backend when a step did not work', async () => {
            const heard: string[] = [];
            const run: InstallRun = new InstallRun(
                playing(async ({ personDone }) => {
                    const waiting = personDone?.(3);
                    run.personDone(3, false);
                    await waiting?.catch((error: Error) => heard.push(error.message));
                    throw new Error('x');
                }),
                plan,
                '1-1',
            );
            await run.start();
            expect(heard[0]).toContain('did not work');
        });
    });
};
