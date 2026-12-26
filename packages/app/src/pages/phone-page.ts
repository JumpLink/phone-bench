// One phone on the cable: what it is, and what the person can do with it.

import GObject from 'gi://GObject?version=2.0';

import { _, fmt, profileFor, unlockQuestion } from '@phone-bench/core';
import type { PhoneFacts, PhoneModel } from '@phone-bench/core';

import { androidCanName, lastRun, linkName, nextStep, phoneLine, phoneView } from '../phone-view.js';
import type { Shell } from '../shell.js';
import { systemName } from '../systems-api.js';
import type { DetectedPhone, StoredRecord } from '../systems-api.js';
import { modelName, sentence } from '../text.js';
import { ask } from '../widgets/ask.js';
import { EmptyState } from '../widgets/empty-state.js';
import '../widgets/keys-row.js';
import { LinkRow } from '../widgets/link-row.js';
import { Rows, linkRow } from '../widgets/parts.js';
import { Pill } from '../widgets/pill.js';
import { BenchPage } from './bench-page.js';
import { FeedbackPage } from './feedback-page.js';
import Template, { GTypeName, InternalChildren } from './phone-page.blp';
import type { Children } from './phone-page.blp';
import { backupPage, capturePage } from './save-page.js';
import { SearchPage } from './search-page.js';
import { SharedFoldersPage } from './shared-folders-page.js';
import { SystemsPage } from './systems-page.js';
import { UnlockPage } from './unlock-page.js';

GObject.type_ensure(EmptyState.$gtype);
GObject.type_ensure(LinkRow.$gtype);
GObject.type_ensure(Pill.$gtype);

export interface PhonePage extends Children {
    _gone: EmptyState;
    _head: EmptyState;
    _systems: LinkRow;
    _report: LinkRow;
    _shared: LinkRow;
    _backup: LinkRow;
    _capture: LinkRow;
    _look: LinkRow;
    _search: LinkRow;
    _choose: Pill;
    _unlock: Pill;
}
export class PhonePage extends BenchPage {
    static {
        GObject.registerClass({ GTypeName, Template, InternalChildren }, this);
    }

    private readonly port: string;
    private readonly models = new Rows(this._models);
    private shown = '';
    private phone: DetectedPhone | undefined;
    /** The model the rows lead to; undefined while the bench cannot tell. */
    private model: PhoneModel | undefined;
    private lastRun: StoredRecord | undefined;

    constructor(shell: Shell, port: string) {
        super(shell);
        this.port = port;
        this.keep(shell.phones.subscribe(() => this.update()));
        this.update();
    }

    protected onSystems(): void {
        if (this.model !== undefined) this.openSystems(this.model);
    }

    protected onReport(): void {
        if (this.lastRun !== undefined) this.shell.push(new FeedbackPage(this.shell, this.lastRun));
    }

    protected onShared(): void {
        if (this.model !== undefined) {
            this.shell.push(new SharedFoldersPage(this.shell, this.model, this.port));
        }
    }

    protected onBackup(): void {
        this.shell.push(backupPage(this.shell, this.port));
    }

    protected onCapture(): void {
        this.shell.push(capturePage(this.shell, this.port));
    }

    /** For a phone without a clear name the person picks it, starting from what it calls itself. */
    protected onKeys(): void {
        if (this.model !== undefined) this.shell.pushGuide(profileFor(this.model));
        else this.shell.push(new SearchPage(this.shell, 'keys', this.phone?.facts.names));
    }

    protected onSearch(): void {
        this.shell.push(new SearchPage(this.shell));
    }

    protected onUnlock(): void {
        const { phone, model } = this;
        const serial = phone?.facts.serial;
        if (phone === undefined || model === undefined || serial === undefined) return;
        ask(unlockQuestion(model.codename, serial), this, () =>
            this.shell.push(new UnlockPage(this.shell, phone)),
        );
    }

    private openSystems(model: PhoneModel): void {
        this.shell.push(new SystemsPage(this.shell, model, this.port));
    }

    private update(): void {
        const phone = this.shell.phones.at(this.port);
        const state = JSON.stringify(phone ?? null);
        // Another phone changed: this page stays as the person reads it.
        if (state === this.shown) return;
        this.shown = state;
        this.phone = phone;
        this._thumb.set_visible(phone !== undefined && phoneView(phone).kind === 'known');
        if (phone === undefined) {
            this._states.set_visible_child(this._gone);
            return;
        }
        this.set_title(phoneLine(phone).title);
        this.showPhone(phone);
        this._states.set_visible_child(this._here);
        // It is another text now, so the person reads it from the top.
        this._here.get_vadjustment().set_value(0);
    }

    private showPhone(phone: DetectedPhone): void {
        const view = phoneView(phone);
        const { kind } = view;
        const { facts } = phone;
        this.model = view.kind === 'known' || view.kind === 'blocked' ? view.model : undefined;
        const unclear = kind === 'choose' || kind === 'unknown';
        const canName = androidCanName(facts.link);

        for (const part of [this._actions, this._facts]) part.set_visible(kind === 'known');
        this._help.set_visible(kind === 'blocked');
        this._models.set_visible(kind === 'choose');
        this._says.set_visible(kind === 'unknown');
        this._naming.set_visible(unclear && canName);
        this._nameless.set_visible(unclear && !canName);
        this._meanwhile.set_visible(kind === 'blocked' || kind === 'unknown');
        this._look.set_visible(this.model !== undefined);
        this._search.set_visible(this.model === undefined);

        switch (view.kind) {
            case 'known':
                this._head.say(
                    'phone-symbolic',
                    modelName(view.model),
                    fmt(_('Codename {codename}'), { codename: view.model.codename }),
                );
                this.showActions(view.model, facts);
                this.showFacts(facts);
                return;
            case 'blocked':
                this._head.say(
                    'dialog-warning-symbolic',
                    view.model === undefined
                        ? _('The phone needs your help')
                        : fmt(_('{phone} needs your help'), { phone: modelName(view.model) }),
                    sentence(view.problem),
                );
                return;
            case 'choose':
                this._head.say(
                    'dialog-question-symbolic',
                    _('Which phone is it?'),
                    _(
                        'The names this phone gives fit several models. You can look at the systems of each one, but the bench does not install: an image for the wrong model can break the phone.',
                    ),
                );
                this.models.show(
                    view.models.map((model) =>
                        linkRow(modelName(model), model.codename, () => this.openSystems(model)),
                    ),
                );
                return;
            case 'unknown':
                this._head.say(
                    'dialog-question-symbolic',
                    canName
                        ? _('The bench cannot tell which phone this is')
                        : _('This phone is not in the list'),
                    canName
                        ? _('What the phone says here names no model, so the bench does not write to it.')
                        : _('No system the bench knows names this phone, so the bench does not write to it.'),
                );
                this._names.set_subtitle(
                    view.names.length === 0 ? _('It gives none.') : view.names.join(', '),
                );
        }
    }

    private showActions(model: PhoneModel, facts: PhoneFacts): void {
        const { bench } = this.shell;
        const choose = nextStep(model, facts) === 'choose';
        const unlocks = !choose && facts.serial !== undefined;
        this._choose.set_visible(!unlocks);
        this._unlock.set_visible(unlocks);
        // What the button at the lower edge does needs no row.
        this._systems.set_visible(!choose);
        this.lastRun = lastRun(bench.backend.records(), facts);
        this._report.set_visible(this.lastRun !== undefined);
        if (this.lastRun !== undefined) {
            this._report.set_title(
                fmt(_('How is {system} doing?'), { system: systemName(bench, this.lastRun.record.system) }),
            );
        }
        // A second system needs an unlocked bootloader.
        this._shared.set_visible(facts.unlocked === true);
        const running = facts.link === 'adb' || facts.link === 'recovery';
        for (const row of [this._backup, this._capture]) row.set_visible(running);
        this._backup.set_subtitle(
            facts.backedUp === true
                ? _('Saved on this computer: IMEI and calibration')
                : _('IMEI and calibration: no download can replace them'),
        );
    }

    private showFacts({ link, unlocked, androidVersion, batteryOk }: PhoneFacts): void {
        this._state.set_subtitle(linkName(link));
        this._bootloader.set_subtitle(
            unlocked === undefined
                ? _('The phone does not say here whether it is unlocked. The bench asks before it writes.')
                : unlocked
                  ? _('Unlocked: another system can be installed.')
                  : _(
                        'Locked: unlock it with the way the manufacturer offers before you install a system. That erases the phone.',
                    ),
        );
        this._android.set_visible(androidVersion !== undefined);
        this._android.set_subtitle(String(androidVersion ?? ''));
        this._battery.set_visible(batteryOk === false);
    }
}
