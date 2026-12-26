// One system on one phone: what is known about it, and the way to get it.

import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import { errorDialog } from '@gjsify/adwaita-app';

import { _, evidenceHint, fmt } from '@phone-bench/core';
import type { Offer, PhoneModel, Release, TestedInstall } from '@phone-bench/core';

import { phoneProblem } from '../phone-view.js';
import { releaseGroups, variantName } from '../release-choice.js';
import type { ReleaseGroup } from '../release-choice.js';
import type { Shell } from '../shell.js';
import { dateText, errorText, escaped, sentence } from '../text.js';
import { EvidenceCard } from '../widgets/evidence-card.js';
import { LinkRow } from '../widgets/link-row.js';
import { icon, infoRow } from '../widgets/parts.js';
import { Pill } from '../widgets/pill.js';
import { BenchPage } from './bench-page.js';
import { InstallPage } from './install-page.js';
import Template, { GTypeName, InternalChildren } from './offer-page.blp';
import type { Children } from './offer-page.blp';

GObject.type_ensure(EvidenceCard.$gtype);
GObject.type_ensure(Pill.$gtype);

export interface OfferPage extends Children {
    _evidence: EvidenceCard;
    _guide: LinkRow;
    _homepage: LinkRow;
    _next: Pill;
    _project: Pill;
}
export class OfferPage extends BenchPage {
    static {
        GObject.registerClass({ GTypeName, Template, InternalChildren }, this);
    }

    private readonly model: PhoneModel;
    private readonly offer: Offer;
    private readonly port: string | undefined;
    private readonly groups: readonly ReleaseGroup[];

    constructor(shell: Shell, model: PhoneModel, offer: Offer, port?: string) {
        super(shell);
        this.model = model;
        this.offer = offer;
        this.port = port;
        const { system, evidence, notes, releases, support } = offer;
        const automatic = support === 'automatic';
        this.groups = automatic ? releaseGroups(releases) : [];
        this.set_title(system.name);
        this._summary.set_label(system.summary());
        this._evidence.showEvidence(evidence, evidenceHint(evidence));
        const reports = evidence.kind === 'untested' ? [] : evidence.reports;
        for (const report of reports) this._reports.add(this.reportRow(report));
        this._reports.set_visible(evidence.kind !== 'untested');
        for (const note of notes) this._notes.add(infoRow(note));
        this._notes.set_visible(notes.length > 0);
        this._guide.set_subtitle(system.guide);
        this._homepage.set_subtitle(system.homepage);

        for (const part of [this._choice, this._problem, this._next]) part.set_visible(automatic);
        for (const part of [this._guided, this._project]) part.set_visible(!automatic);
        if (automatic) this.showChoice();
        else this.showGuided();
    }

    protected onGuide(): void {
        this.shell.open(this.offer.system.guide);
    }

    protected onHomepage(): void {
        this.shell.open(this.offer.system.homepage);
    }

    protected onProject(): void {
        this.shell.open(this.offer.system.installer?.url ?? this.offer.url);
    }

    protected onRelease(): void {
        const { releases = [], published = '' } = this.groups[this._release.get_selected()] ?? {};
        this._release.set_subtitle(published);
        const before = this._variant.get_selected_item() as Gtk.StringObject | null;
        const names = releases.map(variantName);
        this._variant.set_model(Gtk.StringList.new(names));
        // The person chose Phosh: another release keeps it when it has one.
        this._variant.set_selected(Math.max(0, names.indexOf(before?.get_string() ?? '')));
        this._variant.set_visible(releases.length > 1 || releases[0]?.variant !== undefined);
    }

    protected onContinue(): void {
        const release = this.groups[this._release.get_selected()]?.releases[this._variant.get_selected()];
        if (release !== undefined) this.review(release);
    }

    private reportRow({ result, version, variant, date, note, issue }: TestedInstall): Gtk.Widget {
        const title = result === 'worked' ? _('Worked') : _('Failed');
        const about = [version, variant, dateText(date)].filter(Boolean).join(', ');
        const text = note === undefined ? about : `${about}\n${note}`;
        const mark = result === 'worked' ? 'object-select-symbolic' : 'dialog-error-symbolic';
        if (issue === undefined) return infoRow(title, text, mark);
        const row = this.webRow(title, issue, text);
        row.add_prefix(icon(mark));
        return row;
    }

    private webRow(title: string, url: string, subtitle = url): LinkRow {
        const row = new LinkRow({ title, subtitle });
        row.endIcon = 'adw-external-link-symbolic';
        row.connect('activated', () => this.shell.open(url));
        return row;
    }

    private showGuided(): void {
        const { system, url } = this.offer;
        const { installer } = system;
        const page = _('Open the page for this phone');
        this._project.text =
            installer === undefined ? page : fmt(_('Open {installer}'), { installer: installer.name });
        if (installer !== undefined) this._guided.add(this.webRow(page, url));
        this._guided.set_description(
            installer === undefined
                ? _(
                      'Phone Bench does not install this system itself. The guide of the project leads you through it.',
                  )
                : escaped(
                      fmt(
                          _(
                              'Phone Bench does not install this system itself. The project has its own program for it: {installer}.',
                          ),
                          { installer: installer.name },
                      ),
                  ),
        );
    }

    private showChoice(): void {
        this._release.set_model(Gtk.StringList.new(this.groups.map(({ label }) => label)));
        this.onRelease();
        const update = (): void => {
            const text = phoneProblem(this.model, this.shell.phones.at(this.port));
            this._problem.set_label(text ?? _('Nothing is written yet. You see all the steps first.'));
            this._next.set_sensitive(text === undefined);
        };
        this.keep(this.shell.phones.subscribe(update));
        update();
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
