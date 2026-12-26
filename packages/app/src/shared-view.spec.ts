import { describe, expect, it } from '@gjsify/unit';

import { matchPhone, sharedFoldersConfirmation } from '@phone-bench/core';
import type { PhoneModel } from '@phone-bench/core';

import { DEMO_MODELS, demoSystems } from './demo-systems.js';
import { androidLine, choiceProblem } from './shared-view.js';
import type { SharedFoldersState } from './systems-api.js';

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
    });
};
