import { describe, expect, it } from '@gjsify/unit';

import {
    matchPhone,
    partitionConfirmation,
    sharedFoldersConfirmation,
    sharingProblems,
} from '@phone-bench/core';
import type { PhoneModel } from '@phone-bench/core';

import { DEMO_MODELS, demoSystems } from './demo-systems.js';
import {
    androidLine,
    changeProgress,
    choiceProblem,
    largestGib,
    linuxLine,
    otherProblems,
    roomProblem,
} from './shared-view.js';
import type { PackageEvent, SharedFoldersState } from './systems-api.js';

const state = (more: Partial<SharedFoldersState> = {}): SharedFoldersState => ({
    partition: true,
    folders: ['pictures', 'music'],
    android: 'current',
    problems: [],
    ...more,
});

export default async () => {
    await describe('the page of the shared folders', async () => {
        await it('has nothing to do for the choice the phone has', async () => {
            expect(choiceProblem({ before: state(), folders: ['music', 'pictures'] })).toContain('present');
            expect(choiceProblem({ before: state(), folders: ['music'] })).toBeUndefined();
            expect(choiceProblem({ before: state(), folders: [] })).toBeUndefined();
            // The zip alone renews the files of Android.
            expect(
                choiceProblem({ before: state(), folders: ['music', 'pictures'], rom: '/l.zip' }),
            ).toBeUndefined();
        });

        await it('asks for the zip while Android shares nothing', async () => {
            const before = state({ android: 'none' });
            expect(choiceProblem({ before, folders: ['music'] })).toContain('zip');
            expect(choiceProblem({ before, folders: ['music'], rom: '/l.zip' })).toBeUndefined();
        });

        await it('goes on when the phone could not be read', async () => {
            expect(choiceProblem({ folders: ['music'] })).toBeUndefined();
            const lines = (['current', 'other', 'none', 'unknown'] as const).map(
                (android) => androidLine(android).title,
            );
            expect(new Set(lines).size).toBe(4);
        });

        await it('can be played in the demo', async () => {
            const backend = demoSystems(0);
            const phone = (await backend.phones()).find(({ port }) => port === '1-9');
            if (phone === undefined) throw new Error('the demo has no phone with two systems');
            expect(matchPhone(phone.facts, DEMO_MODELS).kind).toBe('exact');
            expect((await backend.sharedFolders('1-9')).folders).toContain('pictures');
            expect((await backend.sharedFolders('1-7')).partition).toBe(false);
            const model = DEMO_MODELS.find(({ codename }) => codename === 'apollon') as PhoneModel;
            const plan = await backend.planSharedFolders(model, phone, { folders: ['documents'] });
            await backend.shareFolders(plan, { confirm: sharedFoldersConfirmation(plan) });
            expect((await backend.sharedFolders('1-9')).folders).toStrictEqual(['documents']);
        });

        await it('asks for a size and suggests none', async () => {
            const backend = demoSystems(0);
            const model = DEMO_MODELS.find(({ codename }) => codename === 'apollon') as PhoneModel;
            const fairphone = DEMO_MODELS.find(({ codename }) => codename === 'FP4') as PhoneModel;
            const space = await backend.sharedPartition('1-10');
            // 96 GiB, less the 21 in use and the 4 that stay free.
            expect(largestGib(space)).toBe(71);
            expect(roomProblem(model, space, 0)).toContain('Choose');
            expect(roomProblem(model, space, 20)).toBeUndefined();
            expect(roomProblem(fairphone, space, 20)).toContain('nobody has made');
            const room = { bytes: 10 * 2 ** 30, used: 2 ** 30, largestShared: 2 ** 29 };
            expect(roomProblem(model, { ...space, room }, 0)).toContain('no room');
            expect(linuxLine(room, 4)).toContain('6.0 GiB');
        });

        await it('makes no partition that Android could not use', async () => {
            const problems = sharingProblems({ partition: false, view: false, vbmetaFlags: 3 });
            expect(otherProblems(state({ partition: false, problems })).join()).toContain('sdcardfs');
            const alone = sharingProblems({ partition: false, view: true, vbmetaFlags: 3 });
            expect(otherProblems(state({ partition: false, problems: alone }))).toStrictEqual([]);
        });

        await it('never goes back while the partition is made or taken away', async () => {
            const kinds: PackageEvent['kind'][] = ['open', 'run', 'resize', 'table', 'bootloader', 'format'];
            for (const change of ['make', 'undo'] as const) {
                const progress = changeProgress(change);
                const seen = [...kinds, 'restart' as const].map(progress);
                expect(seen).toStrictEqual([...seen].sort((one, other) => one - other));
                expect((seen[0] ?? 0) > 0).toBe(true);
                expect((seen.at(-1) ?? 1) < 1).toBe(true);
            }
        });

        await it('plays the partition made and taken away', async () => {
            const backend = demoSystems(0);
            const phone = (await backend.phones()).find(({ port }) => port === '1-10');
            if (phone === undefined) throw new Error('the demo has no phone without the partition');
            const model = DEMO_MODELS.find(({ codename }) => codename === 'apollon') as PhoneModel;
            for (const bytes of [20 * 2 ** 30, undefined]) {
                const plan = await backend.planPartitionChange(model, phone, { bytes });
                const progress = changeProgress(plan.change);
                const seen: number[] = [];
                await backend.changePartition(plan, {
                    confirm: partitionConfirmation(plan),
                    onEvent: ({ kind }) => seen.push(progress(kind)),
                });
                // Each step counts.
                expect(new Set(seen).size).toBe(seen.length);
                expect((await backend.sharedFolders('1-10')).partition).toBe(bytes !== undefined);
            }
        });
    });
};
