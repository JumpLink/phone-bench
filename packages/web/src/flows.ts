// The flows the page offers.
//
// A flow is one task with its own UI. The page knows only this interface, so
// a second flow is a new file plus one line in FLOWS: the page and the other
// flows stay untouched.

import { switchRcmFlow } from './flows/switch-rcm.js';

export interface Flow {
    readonly id: string;
    /** The heading; translated when the page is built. */
    title(): string;
    summary(): string;
    /** Builds the UI into the container. */
    mount(container: HTMLElement): void;
}

/** The flows in the order the page shows them. */
export const FLOWS: readonly Flow[] = [switchRcmFlow];
