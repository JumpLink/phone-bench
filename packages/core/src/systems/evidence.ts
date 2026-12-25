// Whether an install was ever seen to work, and the words for it.

import { _, _n, fmt } from '../i18n.js';
import { TESTED } from './tested.js';
import type { Evidence, SystemId, TestedInstall } from './types.js';

export function evidenceFor(
    system: SystemId,
    codename: string,
    tested: readonly TestedInstall[] = TESTED,
): Evidence {
    const reports = tested.filter((entry) => entry.system === system && entry.codename === codename);
    if (reports.length === 0) return { kind: 'untested' };
    const worked = reports.filter(({ result }) => result === 'worked').length;
    if (worked === reports.length) return { kind: 'worked', reports };
    return { kind: worked === 0 ? 'failed' : 'mixed', reports };
}

/** The badge. */
export function evidenceName(evidence: Evidence): string {
    switch (evidence.kind) {
        case 'untested':
            return _('Not tested yet');
        case 'worked':
            return _('Tested');
        case 'failed':
            return _('Failed so far');
        case 'mixed':
            return _('Worked for some');
    }
}

/** What the badge means for the person in front of it. */
export function evidenceHint(evidence: Evidence): string {
    if (evidence.kind === 'untested') {
        return _(
            'The steps follow the guide of the project, but nobody has reported a run on this phone. It may fail and leave the phone without a system.',
        );
    }
    const count = evidence.reports.length;
    const reports = fmt(_n('{count} report', '{count} reports', count), { count });
    const worked = evidence.reports.filter(({ result }) => result === 'worked').length;
    return fmt(_('{reports}, {worked} of them successful.'), { reports, worked });
}
