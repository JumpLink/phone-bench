// The systems one phone can get, each with its evidence.

import Adw from 'gi://Adw?version=1';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

import { _, evidenceName, fmt, profileFor } from '@phone-bench/core';
import type { Offer, PhoneModel } from '@phone-bench/core';

import { pullToRefresh } from '../priel.js';
import type { Pull } from '../priel.js';
import type { Shell } from '../shell.js';
import { systemName } from '../systems-api.js';
import type { OfferList } from '../systems-api.js';
import { errorText, modelName, sentence } from '../text.js';
import {
    column,
    emptyState,
    evidenceBadge,
    evidenceCard,
    group,
    icon,
    infoRow,
    keysRow,
    loading,
    paragraph,
    pill,
    scrolled,
    speak,
} from '../widgets/parts.js';
import { BenchPage } from './bench-page.js';
import { OfferPage } from './offer-page.js';

export class SystemsPage extends BenchPage {
    static {
        GObject.registerClass({ GTypeName: 'PhoneBenchSystemsPage' }, this);
    }

    private readonly model: PhoneModel;
    /** The port of the phone; undefined when the person only looks. */
    private readonly port: string | undefined;
    private readonly again = new Gtk.Button({ iconName: 'view-refresh-symbolic' });
    private readonly spinner = new Adw.Spinner();
    private loads = 0;
    /** The list on the page and the gesture that fetches it again. */
    private shown: { readonly place: Adw.Bin; readonly pull: Pull } | undefined;

    constructor(shell: Shell, model: PhoneModel, port?: string) {
        super(shell, fmt(_('Systems for {phone}'), { phone: modelName(model) }));
        this.model = model;
        this.port = port;
        this.again.set_tooltip_text(_('Fetch the lists of the projects again'));
        this.again.connect('clicked', () => void this.load(true));
        this.header.pack_end(this.again);
        const keys = new Gtk.ShortcutController({ scope: Gtk.ShortcutScope.MANAGED });
        for (const key of ['F5', '<primary>r']) {
            keys.add_shortcut(
                new Gtk.Shortcut({
                    trigger: Gtk.ShortcutTrigger.parse_string(key),
                    action: Gtk.CallbackAction.new(() => {
                        if (!this.get_mapped() || !this.again.get_sensitive()) return false;
                        void this.load(true);
                        return true;
                    }),
                }),
            );
        }
        this.add_controller(keys);
        void this.load(false);
    }

    /** A list that is there stays while the bench asks again, so nothing jumps under the finger. */
    private async load(refresh: boolean): Promise<void> {
        const load = ++this.loads;
        this.busy(true);
        if (this.shown === undefined) this.view.set_content(loading(_('Asking the projects')));
        try {
            const list = await this.shell.bench.backend.offers(this.model, refresh);
            if (this.released || load !== this.loads) return;
            this.show_(list);
        } catch (error) {
            if (this.released || load !== this.loads) return;
            if (this.shown === undefined) this.showError(errorText(error));
            else this.shell.toast(_('The systems could not be read'));
        } finally {
            if (load === this.loads) this.busy(false);
        }
    }

    private busy(busy: boolean): void {
        this.again.set_sensitive(!busy);
        const show = this.shown?.pull.show;
        if (busy && this.shown !== undefined && show === undefined) this.again.set_child(this.spinner);
        else this.again.set_icon_name('view-refresh-symbolic');
        show?.(busy);
    }

    private showError(text: string): void {
        const page = emptyState('dialog-error-symbolic', _('The systems could not be read'), text);
        page.append(pill(_('Try again'), () => void this.load(true)));
        this.view.set_content(page);
    }

    private showList(list: Gtk.Widget): void {
        if (this.shown === undefined) {
            const place = new Adw.Bin();
            this.shown = { place, pull: pullToRefresh(scrolled(place), () => void this.load(true)) };
            this.view.set_content(this.shown.pull.widget);
        }
        this.shown.place.set_child(list);
    }

    private show_({ offers, problems }: OfferList): void {
        const children: Gtk.Widget[] = [];
        if (offers.length === 0) {
            children.push(
                emptyState(
                    'phone-symbolic',
                    _('No system found'),
                    problems.length === 0
                        ? _('None of the projects the bench knows supports this phone.')
                        : _('Some projects did not answer, so there may be one after all.'),
                ),
            );
        } else {
            const untested = offers.find(({ evidence }) => evidence.kind === 'untested');
            if (untested !== undefined) {
                children.push(
                    evidenceCard(
                        untested.evidence,
                        _(
                            'Nobody has reported yet whether systems with this mark work on this phone. The install may fail and leave the phone without a system. If you try one, tell us how it went.',
                        ),
                    ),
                );
            }
            children.push(this.list(offers));
        }
        if (problems.length > 0) {
            children.push(
                group(
                    _('No answer'),
                    problems.map(({ system, error }) =>
                        infoRow(
                            systemName(this.shell.bench, system),
                            sentence(error),
                            'dialog-warning-symbolic',
                        ),
                    ),
                    _('The bench could not read the lists of these projects.'),
                ),
            );
        }
        children.push(group('', [keysRow(() => this.shell.pushGuide(profileFor(this.model)))]));
        this.showList(column(children));
    }

    private list(offers: readonly Offer[]): Gtk.Widget {
        const list = new Gtk.ListBox({ selectionMode: Gtk.SelectionMode.NONE });
        list.add_css_class('boxed-list');
        for (const offer of offers) list.append(this.row(offer));
        list.connect('row-activated', (_list, row) => {
            const offer = offers[row.get_index()];
            if (offer !== undefined) {
                this.shell.push(new OfferPage(this.shell, this.model, offer, this.port));
            }
        });
        const made = group(_('Systems'));
        made.add(list);
        return made;
    }

    /** The badge wraps below the name on a narrow window instead of squeezing the text. */
    private row(offer: Offer): Gtk.ListBoxRow {
        const { system, evidence, support } = offer;
        const title = new Adw.WrapBox({ childSpacing: 12, lineSpacing: 6 });
        title.append(paragraph(system.name, 'heading'));
        title.append(evidenceBadge(evidence));
        const how =
            support === 'automatic'
                ? _('Phone Bench can install it.')
                : system.installer === undefined
                  ? _('You install it with the guide of the project.')
                  : fmt(_('You install it with {installer}.'), { installer: system.installer.name });
        const text = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 4, hexpand: true });
        text.append(title);
        text.append(paragraph(system.summary()));
        text.append(paragraph(how, 'dimmed', 'caption'));
        const line = new Gtk.Box({
            spacing: 12,
            marginTop: 12,
            marginBottom: 12,
            marginStart: 12,
            marginEnd: 12,
        });
        line.append(text);
        line.append(icon('go-next-symbolic'));
        const row = new Gtk.ListBoxRow({ child: line });
        speak(row, [system.name, evidenceName(evidence), system.summary(), how].join('. '));
        return row;
    }
}
