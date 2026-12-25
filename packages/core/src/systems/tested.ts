// The installs somebody has reported, run by the bench itself on a real phone.
//
// An entry comes from a public report (see `report.ts`). An install done by hand
// does not count: this list says whether the steps of the bench work.

import type { TestedInstall } from './types.js';

export const TESTED: readonly TestedInstall[] = [
    {
        system: 'lineageos',
        codename: 'apollon',
        version: '24.0-20261219',
        date: '2026-12-25',
        result: 'worked',
        issue: 'https://github.com/JumpLink/phone-bench/issues/18',
        note: 'Calls and mobile data over LTE work as well.',
    },
];
