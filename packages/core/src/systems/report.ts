// The report of an install: what a person can send so that others know whether it works.
//
// Nothing is sent from here. The report is text the person reads and may
// change, and a link that opens a new issue in the browser with it. GitHub
// publishes it only when the person presses the button there.

import { inEnglish } from '../i18n.js';
import { recoveryNote } from './package.js';
import type { InstallRecord } from './types.js';

export const REPORT_REPOSITORY = 'https://github.com/JumpLink/phone-bench';

/** What the person adds. */
export interface Feedback {
    /** The person's word counts: a run can end well and the phone still not start. */
    readonly outcome: 'worked' | 'partly' | 'failed';
    /** Works or not, by the person's own test; missing means not tried. */
    readonly checks: Readonly<Partial<Record<FeedbackCheck, boolean>>>;
    readonly comment: string;
}

export const FEEDBACK_CHECKS = [
    'starts',
    'display',
    'touch',
    'wifi',
    'bluetooth',
    'calls',
    'mobile-data',
    'sound',
    'camera',
    'charging',
] as const;
export type FeedbackCheck = (typeof FEEDBACK_CHECKS)[number];

/** GitHub refuses a longer address; the link then carries a shortened text. */
export const MAX_URL_LENGTH = 7500;

const CLEAN: readonly (readonly [RegExp, string])[] = [
    [/(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, '<mail>'],
    [/\b[0-9a-f]{2}(?:[:-][0-9a-f]{2}){5}\b/gi, '<mac>'],
    [/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<ip>'],
    // No IMEI starts with zeros, but the registers in the log of a crash do.
    [/\b(?!0{4})\d{14,17}\b/g, '<imei>'],
    [/\/(?:home|var\/home|root|run\/user|Users)(?:\/[^\s'":,)]*)?/g, '<path>'],
];

/**
 * Takes out what names a person or one phone. `secrets` are known values, such
 * as the serial; a serial has no shape a pattern could find.
 */
export function cleanText(text: string, secrets: readonly string[] = []): string {
    let clean = text;
    for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
        if (secret.length >= 4) clean = clean.split(secret).join('<removed>');
    }
    for (const [pattern, name] of CLEAN) clean = clean.replace(pattern, name);
    return clean;
}

/** The rows of what a phone or a program said, without the characters that could steer a terminal. */
export const plainRows = (text: string): string[] =>
    text
        .split(/[\r\n]+/)
        .map((row) => row.replace(/\p{Cc}/gu, ' ').trimEnd())
        .filter((row) => row !== '');

const RESULT = { true: 'yes', false: 'no' } as const;

/** The title of the issue. English, like the whole report: other people read it. */
export function reportTitle(record: InstallRecord, feedback: Feedback): string {
    return `Install report: ${record.system} on ${record.codename}: ${feedback.outcome}`;
}

/** The report as Markdown, with the record as JSON at the end for `tested.ts`. */
export function reportText(
    record: InstallRecord,
    feedback: Feedback,
    secrets: readonly string[] = [],
): string {
    const checks = FEEDBACK_CHECKS.flatMap((check) => {
        const works = feedback.checks[check];
        return works === undefined ? [] : [`| ${check} | ${RESULT[`${works}`]} |`];
    });
    const steps = record.steps.map(
        ({ text, english, result, seconds }, index) =>
            `${index + 1}. ${english ?? text}: ${result} (${Math.round(seconds)} s)`,
    );
    const tools = Object.entries(record.tools).map(([name, version]) => `${name} ${version}`);
    const comment = feedback.comment.trim();
    const { recovery } = record;
    const data = {
        system: record.system,
        codename: record.codename,
        version: record.version,
        ...(record.variant !== undefined && { variant: record.variant }),
        date: record.startedAt.slice(0, 10),
        result: feedback.outcome === 'worked' ? 'worked' : 'failed',
    };
    const text = [
        `**${record.system} ${record.version}**${record.variant === undefined ? '' : ` (${record.variant})`}, ` +
            `channel ${record.channel}, on **${record.codename}**`,
        `Outcome: **${feedback.outcome}**. The run itself: ${record.result}.`,
        ...(comment === '' ? [] : ['### Comment', comment]),
        ...(checks.length === 0 ? [] : ['### What works', ['| | |', '|---|---|', ...checks].join('\n')]),
        '### Steps',
        steps.join('\n'),
        ...(recovery === undefined ? [] : [inEnglish(() => recoveryNote(recovery.opened))]),
        ...(record.error === undefined ? [] : ['### Error', `\`\`\`\n${record.error}\n\`\`\``]),
        `Tools: ${tools.join(', ')}. Plan ${record.planId}.`,
        `\`\`\`json\n${JSON.stringify(data)}\n\`\`\``,
    ].join('\n\n');
    return cleanText(text, secrets);
}

/** The address that opens a new issue with the report in it. Opening it sends nothing yet. */
export function reportUrl(title: string, text: string): string {
    const address = (body: string): string =>
        `${REPORT_REPOSITORY}/issues/new?${[
            ['title', title],
            ['labels', 'install-report'],
            ['body', body],
        ]
            .map(([key, value]) => `${key}=${encodeURIComponent(value as string)}`)
            .join('&')}`;
    const whole = address(text);
    if (whole.length <= MAX_URL_LENGTH) return whole;
    const note = '\n\n(shortened: paste the full report here)';
    // By characters, not UTF-16 units: half a pair cannot be encoded.
    const letters = [...text];
    let low = 0;
    let high = letters.length;
    while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (address(letters.slice(0, middle).join('') + note).length <= MAX_URL_LENGTH) low = middle;
        else high = middle - 1;
    }
    return address(letters.slice(0, low).join('') + note);
}
