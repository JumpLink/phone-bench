// The Switch error-code explanations, without a console: the accepted
// spellings, the refusal of an unknown code, and the verified record.

import { describe, expect, it } from '@gjsify/unit';

import { UsageError } from './errors.js';
import { diagnosisRecord, normalizeDiagnosisCode } from './switch/diagnosis.js';

/** The message a call throws; the matcher takes only Error itself. */
function failure(action: () => unknown): string {
    try {
        action();
    } catch (error) {
        expect(error instanceof UsageError).toBe(true);
        return (error as Error).message;
    }
    return 'no error';
}

export default async () => {
    await describe('normalizing a Switch error code', async () => {
        await it('accepts the code, its hex result and the 0x form, in any case', () => {
            expect(normalizeDiagnosisCode('2002-2629')).toBe('2002-2629');
            expect(normalizeDiagnosisCode(' 148A02 ')).toBe('2002-2629');
            expect(normalizeDiagnosisCode('0x148a02')).toBe('2002-2629');
        });

        await it('refuses an unknown code with a usage error that names it', () => {
            expect(failure(() => normalizeDiagnosisCode('9999-0000'))).toContain('9999-0000');
        });
    });

    await describe('the diagnosis record', async () => {
        const record = diagnosisRecord('0x148a02');

        await it('names the failure and its result code', () => {
            expect(record.code).toBe('2002-2629');
            expect(record.result_hex).toBe('0x148A02');
            expect(record.name).toBe('GameCardInitializeAsicFailure');
            expect(record.meaning).toContain('game-card ASIC');
        });

        await it('keeps the workaround, what it does and what it cannot do', () => {
            expect(record.safe_workaround.hekate_pkg3).toContain('kip1patch=nogc');
            expect(record.safe_workaround.atmosphere_fusee_secondary).toContain('nogc = 1');
            expect(record.safe_workaround.effect).toContain('does not repair');
        });

        await it('says what it was verified on', () => {
            expect(record.verified).toStrictEqual({
                date: '2026-11-27',
                hos: '17.0.1',
                atmosphere: '1.12.2',
                hekate: '6.5.5',
                result: 'Atmosphere emuMMC reached the HOME menu with kip1patch=nogc.',
            });
        });

        await it('warns before a write and cites its sources', () => {
            expect(record.warnings).toHaveLength(3);
            expect(record.warnings[0]).toContain('Do not run a HOS update');
            expect(record.sources).toHaveLength(2);
            expect(record.sources.every((source) => source.startsWith('https://'))).toBe(true);
        });
    });
};
