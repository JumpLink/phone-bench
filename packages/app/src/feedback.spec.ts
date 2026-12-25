import { describe, expect, it } from '@gjsify/unit';

import { FEEDBACK_CHECKS, MAX_URL_LENGTH } from '@phone-bench/core';

import { demoSystems } from './demo-systems.js';
import { checkName, firstDraft, reportOf, withCheck } from './feedback.js';
import type { StoredRecord } from './systems-api.js';

export default async () => {
    const [good, bad] = demoSystems(0).records() as readonly [StoredRecord, StoredRecord];

    await describe('the feedback form', async () => {
        await it('answers only for a run that failed', async () => {
            expect(firstDraft(bad.record).outcome).toBe('failed');
            expect(firstDraft(good.record).outcome).toBe(undefined);
            expect(reportOf(good, firstDraft(good.record))).toBe(undefined);
        });

        await it('leaves out what was not tried', async () => {
            let draft = withCheck({ ...firstDraft(good.record), outcome: 'partly' }, 'wifi', true);
            draft = withCheck(draft, 'camera', false);
            draft = withCheck(withCheck(draft, 'sound', true), 'sound', undefined);
            const text = reportOf(good, draft)?.text ?? '';
            expect(text.includes('| wifi | yes |')).toBe(true);
            expect(text.includes('| camera | no |')).toBe(true);
            expect(text.includes('| sound |')).toBe(false);
        });

        await it('takes the secrets out of the comment', async () => {
            const comment = `serial ${good.secrets[0]}`;
            const report = reportOf(good, { outcome: 'worked', checks: {}, comment });
            expect(report?.text.includes(good.secrets[0] ?? '')).toBe(false);
            expect(report?.url.includes(good.secrets[0] ?? '')).toBe(false);
        });

        await it('says when the link does not hold all of the report', async () => {
            const short = reportOf(good, { outcome: 'worked', checks: {}, comment: 'fine 👍' });
            expect(short?.shortened).toBe(false);
            const long = reportOf(good, { outcome: 'worked', checks: {}, comment: 'ü'.repeat(3000) });
            expect(long?.shortened).toBe(true);
            expect((long?.url.length ?? 0) <= MAX_URL_LENGTH).toBe(true);
            expect(long?.text.includes('ü'.repeat(3000))).toBe(true);
        });

        await it('has a name of its own for every check', async () => {
            expect(new Set(FEEDBACK_CHECKS.map(checkName)).size).toBe(FEEDBACK_CHECKS.length);
        });
    });
};
