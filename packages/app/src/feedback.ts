// From the form to the report: what the person says, and the issue it becomes.

import { _, reportText, reportTitle, reportUrl } from '@phone-bench/core';
import type { Feedback, FeedbackCheck, InstallRecord } from '@phone-bench/core';

import type { StoredRecord } from './systems-api.js';

export type Outcome = Feedback['outcome'];
export const OUTCOMES: readonly Outcome[] = ['worked', 'partly', 'failed'];

/** The form before it is complete: the outcome has to come from the person. */
export type Draft = Omit<Feedback, 'outcome'> & { readonly outcome?: Outcome };

/** A failed run answers the first question. A finished one does not: the phone may still not start. */
export function firstDraft(record: InstallRecord): Draft {
    return { checks: {}, comment: '', ...(record.result === 'failed' && { outcome: 'failed' }) };
}

/** `undefined` for "not tried": the report leaves it out. */
export function withCheck(draft: Draft, check: FeedbackCheck, works: boolean | undefined): Draft {
    const { [check]: _old, ...others } = draft.checks;
    return { ...draft, checks: works === undefined ? others : { ...others, [check]: works } };
}

export interface Report {
    readonly title: string;
    /** All of it, whatever the address could carry. */
    readonly text: string;
    readonly url: string;
    /** The address holds only the beginning; the person has to paste the text. */
    readonly shortened: boolean;
}

/** The report, or undefined until the person has said how it went. */
export function reportOf({ record, secrets }: StoredRecord, draft: Draft): Report | undefined {
    const { outcome } = draft;
    if (outcome === undefined) return undefined;
    const feedback: Feedback = { ...draft, outcome };
    const title = reportTitle(record, feedback);
    const text = reportText(record, feedback, secrets);
    const url = reportUrl(title, text);
    return { title, text, url, shortened: !url.endsWith(`&body=${encodeURIComponent(text)}`) };
}

export function outcomeName(outcome: Outcome): string {
    switch (outcome) {
        case 'worked':
            return _('It worked');
        case 'partly':
            return _('Partly');
        case 'failed':
            return _('It failed');
    }
}

export function checkName(check: FeedbackCheck): string {
    switch (check) {
        case 'starts':
            return _('The phone starts');
        case 'display':
            return _('Screen');
        case 'touch':
            return _('Touch');
        case 'wifi':
            return _('Wi-Fi');
        case 'bluetooth':
            return _('Bluetooth');
        case 'calls':
            return _('Phone calls');
        case 'mobile-data':
            return _('Mobile data');
        case 'sound':
            return _('Sound');
        case 'camera':
            return _('Camera');
        case 'charging':
            return _('Charging');
    }
}
