// The one question before the bench does something that can erase data.
//
// The terminal, the MCP server and the app all ask the same: what it will do,
// what that means, and yes or no. Nobody has to type a phrase.

import { _, fmt } from './i18n.js';
import type { TryPlan } from './porting/index.js';
import { PHONE_MODELS, PROVIDERS, findProvider } from './systems/index.js';
import type { InstallPlan } from './systems/index.js';

export interface Question {
    readonly title: string;
    /** Which phone it is about, then what a yes means. */
    readonly consequences: readonly string[];
    /** The words on the button for yes. */
    readonly yes: string;
}

export function installQuestion({ model, release, erases, warnings }: InstallPlan, port: string): Question {
    const system = findProvider(PROVIDERS, release.system)?.info.name ?? release.system;
    return {
        title: fmt(_('Erase the {phone} and install {system} {version}?'), {
            phone: `${model.vendor} ${model.name}`,
            system,
            version: release.version,
        }),
        consequences: [
            fmt(_('This is about the phone at USB port {port}.'), { port }),
            fmt(_('This will be erased: {what}'), { what: erases.join(' ') }),
            ...warnings,
            _('Leave the phone on the cable until the end.'),
        ],
        yes: _('Erase and install'),
    };
}

/** `product` is what the bootloader calls the phone, not always its codename. */
export function unlockQuestion(product: string, serial: string): Question {
    const model = PHONE_MODELS.find(
        ({ codename, aliases }) => codename === product || aliases.includes(product),
    );
    const phone = model === undefined ? product : `${model.vendor} ${model.name}`;
    return {
        title: fmt(_('Erase the {phone} and unlock its bootloader?'), { phone }),
        consequences: [
            fmt(_('This is about the phone with the serial number {serial}.'), { serial }),
            _('Everything on the phone is erased: apps, photos, messages and accounts.'),
            _('The bench cannot bring it back. Back up what you want to keep.'),
            _('Whoever holds the unlocked phone can put another system on it.'),
            _('Banking and payment apps may refuse to run, and the warranty may end.'),
        ],
        yes: _('Erase and unlock'),
    };
}

export function tryQuestion({ model, port, image, findings, backedUp }: TryPlan): Question {
    return {
        title: fmt(_('Start {file} on the {phone}?'), {
            file: (image.split('/').at(-1) ?? '').replace(/\p{Cc}/gu, '?'),
            phone: `${model.vendor} ${model.name}`,
        }),
        consequences: [
            fmt(_('This is about the phone at USB port {port}.'), { port }),
            _('The phone restarts, and starts the image once from memory. The bench writes nothing to it.'),
            _('But the image runs with full rights: it can change or erase everything on the phone.'),
            ...(backedUp
                ? []
                : [
                      _(
                          'The bench finds no backup of the data that exists only in this phone, such as its IMEI and its calibration. system-backup makes one.',
                      ),
                  ]),
            ...findings.filter(({ kind }) => kind === 'look').map(({ text }) => text),
        ],
        yes: _('Start the image'),
    };
}

/** The question as plain text, for a terminal or a chat. */
export const questionText = ({ title, consequences }: Question): string =>
    [title, '', ...consequences.map((text) => `- ${text}`)].join('\n');
