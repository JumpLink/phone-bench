// The installs somebody has reported, run by the bench itself on a real phone.
//
// An entry comes from a public report (see `report.ts`). An install done by hand
// does not count: this list says whether the steps of the bench work.

import type { TestedInstall } from './types.js';

export const TESTED: readonly TestedInstall[] = [];
