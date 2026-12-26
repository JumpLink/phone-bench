// The systems one phone can get, each with its evidence.

import Adw from 'gi://Adw?version=1';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

import { _, fmt, profileFor } from '@phone-bench/core';
import type { Offer, PhoneModel } from '@phone-bench/core';

import { pullToRefresh } from '../priel.js';
import type { Pull } from '../priel.js';
import type { Shell } from '../shell.js';
import { systemName } from '../systems-api.js';
import type { OfferList } from '../systems-api.js';
import { errorText, modelName, sentence } from '../text.js';
import { EmptyState } from '../widgets/empty-state.js';
import { EvidenceCard } from '../widgets/evidence-card.js';
import '../widgets/keys-row.js';
import { Rows, infoRow } from '../widgets/parts.js';
import '../widgets/pill.js';
import { SystemRow } from '../widgets/system-row.js';
import { BenchPage } from './bench-page.js';
import { OfferPage } from './offer-page.js';
import Template, { GTypeName, InternalChildren } from './systems-page.blp';
import type { Children } from './systems-page.blp';

GObject.type_ensure(EmptyState.$gtype);
GObject.type_ensure(EvidenceCard.$gtype);

export interface SystemsPage extends Children {
    _none: EmptyState;
    _unread: EmptyState;
    _untested: EvidenceCard;
}
export class SystemsPage extends BenchPage {
    static {
        GObject.registerClass({ GTypeName, Template, InternalChildren }, this);
    }

    private readonly model: PhoneModel;
    /** The port of the phone; undefined when the person only looks. */
    private readonly port: string | undefined;
    private readonly spinner = new Adw.Spinner();
    private readonly silent = new Rows(this._silent);
    /** The gesture that fetches the list again. */
    private readonly pull: Pull;
    private loads = 0;
    /** The systems on the page; undefined until the projects have answered once. */
    private offers: readonly Offer[] | undefined;

    constructor(shell: Shell, model: PhoneModel, port?: string) {
        super(shell);
        this.set_title(fmt(_('Systems for {phone}'), { phone: modelName(model) }));
        this.model = model;
        this.port = port;
        // Priel is optional, so no template can name it: its view goes around the list here.
        this._place.set_child(null);
        this.pull = pullToRefresh(this._list, () => void this.load(true));
        this._place.set_child(this.pull.widget);
        // A template has no spelling for a callback action.
        const keys = new Gtk.ShortcutController({ scope: Gtk.ShortcutScope.MANAGED });
        for (const key of ['F5', '<primary>r']) {
            keys.add_shortcut(
                new Gtk.Shortcut({
                    trigger: Gtk.ShortcutTrigger.parse_string(key),
                    action: Gtk.CallbackAction.new(() => {
                        if (!this.get_mapped() || !this._again.get_sensitive()) return false;
                        void this.load(true);
                        return true;
                    }),
                }),
            );
        }
        this.add_controller(keys);
        void this.load(false);
    }

    protected onRefresh(): void {
        void this.load(true);
    }

    protected onKeys(): void {
        this.shell.pushGuide(profileFor(this.model));
    }

    protected onSystem(_list: Gtk.ListBox, row: Gtk.ListBoxRow): void {
        const offer = this.offers?.[row.get_index()];
        if (offer !== undefined) this.shell.push(new OfferPage(this.shell, this.model, offer, this.port));
    }

    /** A list that is there stays while the bench asks again, so nothing jumps under the finger. */
    private async load(refresh: boolean): Promise<void> {
        const load = ++this.loads;
        this.busy(true);
        if (this.offers === undefined) this._states.set_visible_child(this._loading);
        try {
            const list = await this.shell.bench.backend.offers(this.model, refresh);
            if (this.released || load !== this.loads) return;
            this.showList(list);
        } catch (error) {
            if (this.released || load !== this.loads) return;
            if (this.offers === undefined) {
                this._unread.description = errorText(error);
                this._states.set_visible_child(this._unread);
            } else this.shell.toast(_('The systems could not be read'));
        } finally {
            if (load === this.loads) this.busy(false);
        }
    }

    private busy(busy: boolean): void {
        this._again.set_sensitive(!busy);
        const { show } = this.pull;
        if (busy && this.offers !== undefined && show === undefined) this._again.set_child(this.spinner);
        else this._again.set_icon_name('view-refresh-symbolic');
        if (this.offers !== undefined) show?.(busy);
    }

    private showList({ offers, problems }: OfferList): void {
        this.offers = offers;
        this._none.set_visible(offers.length === 0);
        this._none.description =
            problems.length === 0
                ? _('None of the projects the bench knows supports this phone.')
                : _('Some projects did not answer, so there may be one after all.');

        const untested = offers.find(({ evidence }) => evidence.kind === 'untested');
        this._untested.set_visible(untested !== undefined);
        if (untested !== undefined) {
            this._untested.showEvidence(
                untested.evidence,
                _(
                    'Nobody has reported yet whether systems with this mark work on this phone. The install may fail and leave the phone without a system. If you try one, tell us how it went.',
                ),
            );
        }

        this._offered.set_visible(offers.length > 0);
        this._systems.remove_all();
        for (const offer of offers) this._systems.append(new SystemRow(offer));

        this._silent.set_visible(problems.length > 0);
        this.silent.show(
            problems.map(({ system, error }) =>
                infoRow(systemName(this.shell.bench, system), sentence(error), 'dialog-warning-symbolic'),
            ),
        );
        this._states.set_visible_child(this._place);
    }
}
