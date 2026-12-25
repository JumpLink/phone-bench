// The list of known phones, for a person without a phone on the cable.

import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

import { _, _n, fmt, profileFor } from '@phone-bench/core';
import type { PhoneModel } from '@phone-bench/core';

import { searchModels } from '../phone-view.js';
import type { Shell } from '../shell.js';
import { modelName } from '../text.js';
import { column, emptyState, group, linkRow, paragraph, scrolled, speak } from '../widgets/parts.js';
import { BenchPage } from './bench-page.js';
import { SystemsPage } from './systems-page.js';

/** More rows than a person reads; the list has hundreds of phones. */
const SHOWN = 50;

export class SearchPage extends BenchPage {
    static {
        GObject.registerClass({ GTypeName: 'PhoneBenchSearchPage' }, this);
    }

    private readonly goal: 'systems' | 'keys';
    private readonly entry = new Gtk.SearchEntry({ hexpand: true });
    private readonly results = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 12 });

    /** `keys`: the choice leads to the key guide, not to the systems. `names`: what the phone calls itself. */
    constructor(shell: Shell, goal: 'systems' | 'keys' = 'systems', names: readonly string[] = []) {
        super(shell, _('Find a phone'));
        this.goal = goal;
        const guess = names.find((name) => searchModels(shell.bench.models, name).length > 0);
        if (guess !== undefined) this.entry.set_text(guess);
        this.entry.set_placeholder_text(_('Name or codename'));
        speak(this.entry, _('Name or codename of the phone'));
        this.entry.connect('search-changed', () => this.show_());
        this.view.set_content(
            scrolled(
                column(
                    [
                        paragraph(
                            goal === 'keys'
                                ? _('Choose your phone to see its keys.')
                                : _(
                                      'See what a phone could get. To install something, connect the phone by USB.',
                                  ),
                            'dimmed',
                        ),
                        this.entry,
                        this.results,
                    ],
                    12,
                ),
            ),
        );
        this.connect('shown', () => this.entry.grab_focus());
        this.show_();
    }

    private open(model: PhoneModel): void {
        if (this.goal === 'keys') this.shell.pushGuide(profileFor(model));
        else this.shell.push(new SystemsPage(this.shell, model));
    }

    private show_(): void {
        for (let old = this.results.get_first_child(); old !== null; old = this.results.get_first_child()) {
            this.results.remove(old);
        }
        const found = searchModels(this.shell.bench.models, this.entry.get_text());
        if (found.length === 0) {
            this.results.append(
                emptyState(
                    'system-search-symbolic',
                    _('No phone found'),
                    _('Try fewer letters or the codename. A phone that is missing here has no known system.'),
                ),
            );
            return;
        }
        this.results.append(
            group(
                fmt(_n('{count} phone', '{count} phones', found.length), { count: found.length }),
                found
                    .slice(0, SHOWN)
                    .map((model) => linkRow(modelName(model), model.codename, () => this.open(model))),
            ),
        );
        if (found.length > SHOWN) {
            this.results.append(
                paragraph(
                    fmt(_('These are the first {count}. Type more to find the others.'), { count: SHOWN }),
                    'dimmed',
                ),
            );
        }
    }
}
