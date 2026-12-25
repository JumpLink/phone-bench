// One phone on the cable: what it is, and what the person can do with it.

import GObject from 'gi://GObject?version=2.0';
import type Gtk from 'gi://Gtk?version=4.0';

import { _, fmt, profileFor, unlockQuestion } from '@phone-bench/core';
import type { PhoneFacts, PhoneModel } from '@phone-bench/core';

import { androidCanName, lastRun, linkName, nextStep, phoneLine, phoneView } from '../phone-view.js';
import type { Shell } from '../shell.js';
import { systemName } from '../systems-api.js';
import type { DetectedPhone } from '../systems-api.js';
import { modelName, sentence } from '../text.js';
import { ask } from '../widgets/ask.js';
import { emptyState, group, infoRow, keysRow, linkRow, pill } from '../widgets/parts.js';
import { backupPage, capturePage } from './save-page.js';
import { BenchPage } from './bench-page.js';
import { FeedbackPage } from './feedback-page.js';
import { SearchPage } from './search-page.js';
import { SystemsPage } from './systems-page.js';
import { UnlockPage } from './unlock-page.js';

export class PhonePage extends BenchPage {
    static {
        GObject.registerClass({ GTypeName: 'PhoneBenchPhonePage' }, this);
    }

    private readonly port: string;
    private shown = '';

    constructor(shell: Shell, port: string) {
        super(shell, _('Phone'));
        this.port = port;
        this.keep(shell.phones.subscribe(() => this.update()));
        this.update();
    }

    private update(): void {
        const phone = this.shell.phones.at(this.port);
        const state = JSON.stringify(phone ?? null);
        // Another phone changed: a rebuild would take the focus away.
        if (state === this.shown) return;
        this.shown = state;
        if (phone === undefined) {
            this.showStep();
            this.view.set_content(
                emptyState(
                    'phone-symbolic',
                    _('The phone is not connected'),
                    _('Connect it again. If it restarts, wait until it shows up.'),
                ),
            );
            return;
        }
        this.set_title(phoneLine(phone).title);
        this.showColumn(...this.content(phone));
        const view = phoneView(phone);
        this.showStep(...(view.kind === 'known' ? [this.step(view.model, phone)] : []));
    }

    private content(phone: DetectedPhone): Gtk.Widget[] {
        const view = phoneView(phone);
        switch (view.kind) {
            case 'known':
                return [
                    emptyState(
                        'phone-symbolic',
                        modelName(view.model),
                        fmt(_('Codename {codename}'), { codename: view.model.codename }),
                    ),
                    this.actions(view.model, phone),
                    this.facts(phone.facts),
                ];
            case 'blocked':
                return [
                    emptyState(
                        'dialog-warning-symbolic',
                        view.model === undefined
                            ? _('The phone needs your help')
                            : fmt(_('{phone} needs your help'), { phone: modelName(view.model) }),
                        sentence(view.problem),
                    ),
                    group(_('What to try'), [
                        infoRow(
                            _('Look at the screen of the phone'),
                            _('Unlock it. When it asks about USB debugging, allow it for this computer.'),
                        ),
                        infoRow(
                            _('No question on the screen?'),
                            _(
                                'Switch on USB debugging in the developer options of the phone, then unplug the cable and connect it again.',
                            ),
                        ),
                        infoRow(
                            _('No permission for the USB device?'),
                            _(
                                'Install the Android udev rules of your Linux distribution, then connect the phone again.',
                            ),
                        ),
                    ]),
                    group(
                        _('Meanwhile'),
                        view.model === undefined
                            ? [this.keySearchRow(phone.facts), this.searchRow()]
                            : [this.keysRow(view.model), this.systemsRow(view.model)],
                    ),
                ];
            case 'choose':
                return [
                    emptyState(
                        'dialog-question-symbolic',
                        _('Which phone is it?'),
                        _(
                            'The names this phone gives fit several models. You can look at the systems of each one, but the bench does not install: an image for the wrong model can break the phone.',
                        ),
                    ),
                    group(
                        _('It could be'),
                        view.models.map((model) =>
                            linkRow(modelName(model), model.codename, () => this.openSystems(model)),
                        ),
                    ),
                    this.naming(phone),
                ];
            case 'unknown':
                return [
                    emptyState(
                        'dialog-question-symbolic',
                        androidCanName(phone.facts.link)
                            ? _('The bench cannot tell which phone this is')
                            : _('This phone is not in the list'),
                        androidCanName(phone.facts.link)
                            ? _('What the phone says here names no model, so the bench does not write to it.')
                            : _(
                                  'No system the bench knows names this phone, so the bench does not write to it.',
                              ),
                    ),
                    group(_('What the phone says'), [
                        infoRow(
                            _('Its names'),
                            view.names.length === 0 ? _('It gives none.') : view.names.join(', '),
                        ),
                    ]),
                    this.naming(phone),
                    group(_('Meanwhile'), [this.keySearchRow(phone.facts), this.searchRow()]),
                ];
        }
    }

    /** How the phone gets a clear name. */
    private naming({ facts }: DetectedPhone): Gtk.Widget {
        if (!androidCanName(facts.link)) {
            return group(_('What to try'), [
                infoRow(
                    _('Nothing more on this phone'),
                    _(
                        'The bench has already asked the running system, and nothing else knows the name better.',
                    ),
                ),
            ]);
        }
        return group(
            _('What to try'),
            [
                infoRow(_('1. Start the Android that is on the phone')),
                infoRow(
                    _('2. Allow USB debugging'),
                    _('Switch it on in the developer options, then answer the question on the screen.'),
                ),
                infoRow(
                    _('3. Leave the phone on the cable'),
                    _(
                        'The bench reads the name from Android. For an install it restarts the phone by itself.',
                    ),
                ),
            ],
            _('In this state many phones name only their chip. Android knows the model.'),
        );
    }

    private step(model: PhoneModel, phone: DetectedPhone): Gtk.Widget {
        const { serial } = phone.facts;
        if (nextStep(model, phone.facts) === 'choose' || serial === undefined) {
            return pill(_('Choose a system'), () => this.openSystems(model), 'suggested-action');
        }
        return pill(
            _('Unlock the bootloader'),
            () =>
                void ask(unlockQuestion(model.codename, serial), this, () =>
                    this.shell.push(new UnlockPage(this.shell, phone)),
                ),
            'suggested-action',
        );
    }

    private actions(model: PhoneModel, phone: DetectedPhone): Gtk.Widget {
        // What the button at the lower edge does needs no row.
        const rows = nextStep(model, phone.facts) === 'choose' ? [] : [this.systemsRow(model)];
        const { bench } = this.shell;
        const run = lastRun(bench.backend.records(), phone.facts);
        if (run !== undefined) {
            rows.push(
                linkRow(
                    fmt(_('How is {system} doing?'), { system: systemName(bench, run.record.system) }),
                    _('Others want to know whether it works on this phone'),
                    () => this.shell.push(new FeedbackPage(this.shell, run)),
                    'object-select-symbolic',
                ),
            );
        }
        if (phone.facts.link === 'adb' || phone.facts.link === 'recovery') {
            rows.push(
                linkRow(
                    _('Back up what exists only in this phone'),
                    phone.facts.backedUp === true
                        ? _('Saved on this computer: IMEI and calibration')
                        : _('IMEI and calibration: no download can replace them'),
                    () => this.shell.push(backupPage(this.shell, this.port)),
                    'drive-harddisk-symbolic',
                ),
                linkRow(
                    _('Save drivers and hardware data'),
                    _('For bringing another system to this phone; takes some minutes'),
                    () => this.shell.push(capturePage(this.shell, this.port)),
                    'application-x-firmware-symbolic',
                ),
            );
        }
        return group('', [...rows, this.keysRow(model)]);
    }

    private systemsRow(model: PhoneModel): Gtk.Widget {
        return linkRow(
            _('Systems for this phone'),
            _('What it can run, and who has tested it'),
            () => this.openSystems(model),
            'folder-download-symbolic',
        );
    }

    private keysRow(model: PhoneModel): Gtk.Widget {
        return keysRow(() => this.shell.pushGuide(profileFor(model)));
    }

    /** For a phone without a clear name: the person picks it, starting from what it calls itself. */
    private keySearchRow({ names }: PhoneFacts): Gtk.Widget {
        return keysRow(() => this.shell.push(new SearchPage(this.shell, 'keys', names)));
    }

    private searchRow(): Gtk.Widget {
        return linkRow(
            _('Find your phone in the list'),
            _('See what a known phone could get'),
            () => this.shell.push(new SearchPage(this.shell)),
            'system-search-symbolic',
        );
    }

    private openSystems(model: PhoneModel): void {
        this.shell.push(new SystemsPage(this.shell, model, this.port));
    }

    private facts({ link, unlocked, androidVersion, batteryOk }: PhoneFacts): Gtk.Widget {
        const rows = [
            infoRow(_('State'), linkName(link)),
            infoRow(
                _('Bootloader'),
                unlocked === undefined
                    ? _(
                          'The phone does not say here whether it is unlocked. The bench asks before it writes.',
                      )
                    : unlocked
                      ? _('Unlocked: another system can be installed.')
                      : _(
                            'Locked: unlock it with the way the manufacturer offers before you install a system. That erases the phone.',
                        ),
            ),
        ];
        if (androidVersion !== undefined) rows.push(infoRow(_('Android version'), String(androidVersion)));
        if (batteryOk === false) {
            rows.push(infoRow(_('Battery'), _('Too low for an install. Charge the phone first.')));
        }
        return group(_('This phone'), rows);
    }
}
