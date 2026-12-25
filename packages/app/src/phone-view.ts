// Which page a phone gets, and what stands between it and an install.

import { InstallError, _, requireReady } from '@phone-bench/core';
import type { InstallPlan, PhoneFacts, PhoneModel } from '@phone-bench/core';

import type { ComputerState, DetectedPhone, StoredRecord } from './systems-api.js';
import { errorText, modelName, sentence } from './text.js';

export type PhoneView =
    | { readonly kind: 'known'; readonly model: PhoneModel }
    /** The phone is there, but the bench cannot read it. */
    | { readonly kind: 'blocked'; readonly problem: string; readonly model?: PhoneModel }
    | { readonly kind: 'choose'; readonly models: readonly PhoneModel[] }
    | { readonly kind: 'unknown'; readonly names: readonly string[] };

/** A problem goes first: until it is solved, the rest of what the phone says is incomplete. */
export function phoneView({ match, problem }: DetectedPhone): PhoneView {
    if (problem !== undefined) {
        return { kind: 'blocked', problem, ...(match.kind === 'exact' && { model: match.model }) };
    }
    switch (match.kind) {
        case 'exact':
            return { kind: 'known', model: match.model };
        case 'ambiguous':
            return { kind: 'choose', models: match.models };
        case 'unknown':
            return { kind: 'unknown', names: match.names };
    }
}

export interface PhoneLine {
    readonly title: string;
    readonly subtitle: string;
}

/** The row in the sidebar. */
export function phoneLine(phone: DetectedPhone): PhoneLine {
    const view = phoneView(phone);
    const label = [phone.facts.manufacturer, phone.facts.model].filter(Boolean).join(' ');
    switch (view.kind) {
        case 'known':
            return { title: modelName(view.model), subtitle: linkName(phone.facts.link) };
        case 'blocked':
            return {
                title: view.model !== undefined ? modelName(view.model) : label || _('A phone'),
                subtitle: _('Needs your help'),
            };
        case 'choose':
            return { title: label || _('A phone'), subtitle: _('Fits several models') };
        case 'unknown':
            return { title: label || _('Unknown phone'), subtitle: _('Model not recognised') };
    }
}

export function linkName(link: PhoneFacts['link']): string {
    switch (link) {
        case 'fastboot':
        case 'fastbootd':
            return _('In the bootloader (fastboot)');
        case 'adb':
            return _('The system is running');
        case 'recovery':
            return _('In the recovery');
        case 'sideload':
            return _('In the recovery, waiting for a file');
        case 'usb':
            return _('Connected by USB');
    }
}

/**
 * Whether a start of Android could tell more about the model. Bootloaders often
 * answer the chip (`sdm845`) or a name that several models share.
 */
export const androidCanName = (link: PhoneFacts['link']): boolean => link !== 'adb';

/** Models with an unlock in the bench, and what their bootloader calls itself. */
export const UNLOCKABLE: Readonly<Record<string, string>> = { apollon: 'apollo' };

export const canUnlock = ({ codename }: PhoneModel, { unlocked }: PhoneFacts): boolean =>
    unlocked === false && UNLOCKABLE[codename] !== undefined;

/** The one thing to do next with a phone the bench knows. */
export const nextStep = (model: PhoneModel, facts: PhoneFacts): 'unlock' | 'choose' =>
    facts.serial !== undefined && canUnlock(model, facts) ? 'unlock' : 'choose';

/** The newest install that ran to its end on this phone. A phone without a serial has none. */
export const lastRun = (
    records: readonly StoredRecord[],
    { serial }: PhoneFacts,
): StoredRecord | undefined =>
    serial === undefined
        ? undefined
        : records.find(({ record, secrets }) => record.result === 'done' && secrets.includes(serial));

/** Why the bench cannot plan an install for this phone, or undefined when it can. */
export function phoneProblem(model: PhoneModel, phone: DetectedPhone | undefined): string | undefined {
    if (phone === undefined) return _('Connect this phone by USB to install a system on it.');
    if (phone.problem !== undefined) return sentence(phone.problem);
    if (phone.match.kind !== 'exact') {
        return _('The bench is not sure which model this phone is, so it does not write to it.');
    }
    if (phone.match.model.codename !== model.codename) {
        return _('Another phone is on the cable now. Connect the one you chose.');
    }
    return undefined;
}

/** Why this plan cannot start now. The host checks all of it again before it writes. */
export function installProblem(
    plan: InstallPlan,
    phone: DetectedPhone | undefined,
    computer: ComputerState = {},
): string | undefined {
    const problem = phoneProblem(plan.model, phone);
    if (problem !== undefined || phone === undefined) return problem;
    if (computer.problem !== undefined) return sentence(computer.problem);
    if (phone.facts.unlocked === false) {
        return _(
            'The bootloader of this phone is locked. Unlock it with the way the manufacturer offers, then come back. The bench does not unlock phones.',
        );
    }
    try {
        requireReady(plan, phone.match, phone.facts);
        return undefined;
    } catch (error) {
        if (error instanceof InstallError) return sentence(errorText(error));
        throw error;
    }
}

const plain = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** The phones that fit the words, in the order of their names. Every word has to fit. */
export function searchModels(models: readonly PhoneModel[], query: string): PhoneModel[] {
    const words = query.split(/\s+/).map(plain).filter(Boolean);
    return models
        .filter((model) => {
            const names = [modelName(model), model.codename, ...model.aliases].map(plain);
            return words.every((word) => names.some((name) => name.includes(word)));
        })
        .sort((a, b) => modelName(a).localeCompare(modelName(b), undefined, { numeric: true }));
}
