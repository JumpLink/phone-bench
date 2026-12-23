// The Switch error codes the bench can explain, with the workaround that
// was verified on hardware.
//
// WHY ONLY VERIFIED CODES. A guessed explanation of a NAND or game-card
// error is worse than none: it invites a write that cannot be undone. A code
// enters this table only after the workaround was tested on a console, and
// the record says on which versions.

import { UsageError } from '../errors.js';
import { _, fmt } from '../i18n.js';

/** The workaround that was proven to work. */
export interface DiagnosisWorkaround {
    readonly hekate_pkg3: string;
    readonly atmosphere_fusee_secondary: string;
    readonly effect: string;
}

/** What the workaround was tested on. */
export interface DiagnosisVerified {
    readonly date: string;
    readonly hos: string;
    readonly atmosphere: string;
    readonly hekate: string;
    readonly result: string;
}

/** One explained error code, as the CLI and the MCP tool return it. */
export interface DiagnosisRecord {
    readonly code: string;
    readonly result_hex: string;
    readonly name: string;
    readonly meaning: string;
    readonly safe_workaround: DiagnosisWorkaround;
    readonly verified: DiagnosisVerified;
    readonly warnings: readonly string[];
    readonly sources: readonly string[];
}

/**
 * The canonical form of an error code: `2002-2629`, `148a02` and `0x148a02`
 * all name the same failure.
 */
export function normalizeDiagnosisCode(value: string): string {
    const compact = value.trim().toLowerCase().replaceAll(' ', '');
    if (compact === '2002-2629' || compact === '148a02' || compact === '0x148a02') {
        return '2002-2629';
    }
    throw new UsageError(fmt(_('unsupported error code: {value}'), { value }));
}

/** What a known code means, and what a person can safely do about it. */
export function diagnosisRecord(value: string): DiagnosisRecord {
    const code = normalizeDiagnosisCode(value);
    return {
        code,
        result_hex: '0x148A02',
        name: _('GameCardInitializeAsicFailure'),
        meaning: _(
            'The game-card ASIC did not initialize. The failure also occurs without ' +
                'Atmosphere, so an Atmosphere version mismatch is not the cause.',
        ),
        safe_workaround: {
            hekate_pkg3: _('Add kip1patch=nogc to the hekate PKG3 boot entry.'),
            atmosphere_fusee_secondary: _(
                'Set nogc = 1 under [stratosphere] in stratosphere.ini when ' +
                    'fusee-secondary starts Atmosphere.',
            ),
            effect: _(
                'NOGC disables the physical card reader and bypasses its ' +
                    'initialization. It does not repair the reader or its controller.',
            ),
        },
        verified: {
            date: '2026-11-27',
            hos: '17.0.1',
            atmosphere: '1.12.2',
            hekate: '6.5.5',
            result: _('Atmosphere emuMMC reached the HOME menu with kip1patch=nogc.'),
        },
        warnings: [
            _(
                'Do not run a HOS update, UMS, eMMC/NAND write or NAND repair ' +
                    'for this error code.',
            ),
            _(
                'Re-enabling the reader on an RCM console can update its firmware ' +
                    'and burn fuses. Keep NOGC enabled until the hardware is repaired ' +
                    'or replaced.',
            ),
            _('NAND-Fix-Pro repairs NAND and System corruption. It cannot fix a game-card ASIC failure.'),
        ],
        sources: [
            'https://github.com/CTCaer/hekate/blob/v6.5.5/README.md',
            'https://github.com/Atmosphere-NX/Atmosphere/blob/1.12.2/docs/features/configurations.md',
        ],
    };
}
