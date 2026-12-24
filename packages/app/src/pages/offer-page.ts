// One system on one phone: what is known about it, and the way to get it.

import Adw from 'gi://Adw?version=1';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import { errorDialog } from '@gjsify/adwaita-app';

import { _, fmt } from '@phone-bench/core';
import type { Offer, PhoneModel, Release } from '@phone-bench/core';

import { phoneProblem } from '../phone-view.js';
import { releaseGroups, variantName } from '../release-choice.js';
import type { Shell } from '../shell.js';
import { dateText, errorText, sentence } from '../text.js';
import { evidenceCard, group, icon, infoRow, paragraph, pill, pills } from '../widgets/parts.js';
import { BenchPage } from './bench-page.js';
import { InstallPage } from './install-page.js';

export class OfferPage extends BenchPage {
    static {
        GObject.registerClass({ GTypeName: 'PhoneBenchOfferPage' }, this);
    }

    private readonly model: PhoneModel;
    private readonly offer: Offer;
    private readonly port: string | undefined;

    constructor(shell: Shell, model: PhoneModel, offer: Offer, port?: string) {
        super(shell, offer.system.name);
        this.model = model;
        this.offer = offer;
        this.port = port;
        const { system, evidence, notes } = offer;
        this.showColumn(
            paragraph(system.summary(), 'title-4'),
            evidenceCard(evidence),
            ...this.reports(),
            ...(notes.length === 0
                ? []
                : [
                      group(
                          _('Good to know'),
                          notes.map((note) => infoRow(note)),
                      ),
                  ]),
            ...(offer.support === 'automatic' ? this.choice() : this.guided()),
            group(_('More about it'), [
                this.webRow(_('Install guide of the project'), system.guide),
                this.webRow(_('Website'), system.homepage),
            ]),
        );
    }

    private reports(): Gtk.Widget[] {
        const { evidence } = this.offer;
        if (evidence.kind === 'untested') return [];
        return [
            group(
                _('Reports'),
                evidence.reports.map(({ result, version, variant, date, note, issue }) => {
                    const title = result === 'worked' ? _('Worked') : _('Failed');
                    const about = [version, variant, dateText(date)].filter(Boolean).join(', ');
                    const text = note === undefined ? about : `${about}\n${note}`;
                    const mark = result === 'worked' ? 'object-select-symbolic' : 'dialog-error-symbolic';
                    if (issue === undefined) return infoRow(title, text, mark);
                    const row = this.webRow(title, issue, text);
                    row.add_prefix(icon(mark));
                    return row;
                }),
            ),
        ];
    }

    private webRow(title: string, url: string, subtitle = url): Adw.ActionRow {
        const row = infoRow(title, subtitle);
        row.set_activatable(true);
        row.add_suffix(icon('adw-external-link-symbolic'));
        row.connect('activated', () => this.shell.open(url));
        return row;
    }

    private guided(): Gtk.Widget[] {
        const { system, url } = this.offer;
        const { installer } = system;
        return [
            group(
                _('How to get it'),
                [],
                installer === undefined
                    ? _(
                          'Phone Bench does not install this system itself. The guide of the project leads you through it.',
                      )
                    : fmt(
                          _(
                              'Phone Bench does not install this system itself. The project has its own program for it: {installer}.',
                          ),
                          { installer: installer.name },
                      ),
            ),
            pills(
                ...(installer === undefined
                    ? []
                    : [
                          pill(
                              fmt(_('Open {installer}'), { installer: installer.name }),
                              () => this.shell.open(installer.url),
                              'suggested-action',
                          ),
                      ]),
                pill(
                    _('Open the page for this phone'),
                    () => this.shell.open(url),
                    installer === undefined ? 'suggested-action' : undefined,
                ),
            ),
        ];
    }

    private choice(): Gtk.Widget[] {
        const groups = releaseGroups(this.offer.releases);
        const release = new Adw.ComboRow({
            title: _('Release'),
            model: Gtk.StringList.new(groups.map(({ label }) => label)),
        });
        const variant = new Adw.ComboRow({ title: _('Variant') });
        const chosen = (): Release | undefined =>
            groups[release.get_selected()]?.releases[variant.get_selected()];
        const showVariants = (): void => {
            const { releases = [], published = '' } = groups[release.get_selected()] ?? {};
            release.set_subtitle(published);
            const before = variant.get_selected_item() as Gtk.StringObject | null;
            const names = releases.map(variantName);
            variant.set_model(Gtk.StringList.new(names));
            // The person chose Phosh: another release keeps it when it has one.
            variant.set_selected(Math.max(0, names.indexOf(before?.get_string() ?? '')));
            variant.set_visible(releases.length > 1 || releases[0]?.variant !== undefined);
        };
        release.connect('notify::selected', showVariants);
        showVariants();

        const problem = paragraph('', 'dimmed');
        problem.set_justify(Gtk.Justification.CENTER);
        problem.set_halign(Gtk.Align.CENTER);
        const next = pill(
            _('Continue'),
            () => {
                const wanted = chosen();
                if (wanted !== undefined) this.review(wanted);
            },
            'suggested-action',
        );
        const update = (): void => {
            const text = phoneProblem(this.model, this.shell.phones.at(this.port));
            problem.set_label(text ?? _('Nothing is written yet. You see all the steps first.'));
            next.set_sensitive(text === undefined);
        };
        this.keep(this.shell.phones.subscribe(update));
        update();
        return [group(_('What to install'), [release, variant]), problem, next];
    }

    private review(release: Release): void {
        const phone = this.shell.phones.at(this.port);
        if (phone === undefined) return;
        try {
            const plan = this.shell.bench.backend.plan(this.model, release, phone.facts);
            this.shell.push(new InstallPage(this.shell, this.offer.system, plan, phone));
        } catch (error) {
            void errorDialog(
                this,
                _('This release cannot be installed'),
                sentence(errorText(error)),
                _('Close'),
            );
        }
    }
}
