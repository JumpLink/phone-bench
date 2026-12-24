// Small texts that several pages share.

import GLib from 'gi://GLib?version=2.0';

import { _ } from '@phone-bench/core';
import type { InstallStep, PhoneModel } from '@phone-bench/core';

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The messages of the core start in lower case, for the end of a command line. */
export const sentence = (text: string): string => {
    const whole = `${text.charAt(0).toLocaleUpperCase()}${text.slice(1)}`;
    return /[.!?]$/.test(whole) ? whole : `${whole}.`;
};

/** For the few properties that always read markup, such as the description of a group. */
export const escaped = (text: string): string => GLib.markup_escape_text(text, -1);

export const modelName = ({ vendor, name }: PhoneModel): string => `${vendor} ${name}`;

/** An ISO date or time in the notation of the person's language. */
export function dateText(iso: string): string {
    const [year, month, day] = iso.slice(0, 10).split('-').map(Number);
    if (year === undefined || month === undefined || day === undefined) return iso;
    // `new` returns null for a date that does not exist.
    return GLib.DateTime.new_local(year, month, day, 0, 0, 0)?.format('%x') ?? iso;
}

export const sizeText = (bytes: number | undefined): string =>
    bytes === undefined ? _('The project does not say how large it is.') : GLib.format_size(bytes);

/** What a step means, below its technical name. */
export function stepHint(step: InstallStep): string {
    switch (step.kind) {
        case 'flash':
            switch (step.partition) {
                case 'recovery':
                    return _('The small system that installs and repairs the big one.');
                case 'system':
                    return _('The new system itself.');
                case 'userdata':
                    return _('The largest part of the storage. What was on it is gone.');
                case 'vbmeta':
                    return _('The checks that would refuse to start another system.');
                default:
                    return _('A part the phone needs to start the new system.');
            }
        case 'erase':
            return step.partition === 'userdata'
                ? _('Your apps and files are gone after this step.')
                : _('Settings of the old system that would disturb the new one.');
        case 'boot':
            return _('It runs from memory and is gone after the next restart.');
        case 'sideload':
            return _('The recovery checks the file and installs the system from it.');
        case 'reboot':
            return _('The phone does this itself.');
        case 'person':
            return _('You do this on the phone. The app waits for you.');
    }
}
