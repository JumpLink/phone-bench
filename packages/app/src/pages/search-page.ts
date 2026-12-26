// The list of known phones, for a person without a phone on the cable.

import GObject from 'gi://GObject?version=2.0';

import { _, _n, fmt, profileFor } from '@phone-bench/core';
import type { PhoneModel } from '@phone-bench/core';

import { searchModels } from '../phone-view.js';
import type { Shell } from '../shell.js';
import { modelName } from '../text.js';
import { EmptyState } from '../widgets/empty-state.js';
import { Rows, linkRow } from '../widgets/parts.js';
import { BenchPage } from './bench-page.js';
import Template, { GTypeName, InternalChildren } from './search-page.blp';
import type { Children } from './search-page.blp';
import { SystemsPage } from './systems-page.js';

GObject.type_ensure(EmptyState.$gtype);

/** More rows than a person reads; the list has hundreds of phones. */
const SHOWN = 50;

export interface SearchPage extends Children {
    _none: EmptyState;
}
export class SearchPage extends BenchPage {
    static {
        GObject.registerClass({ GTypeName, Template, InternalChildren }, this);
    }

    private readonly goal: 'systems' | 'keys';
    private readonly rows = new Rows(this._found);

    /** `keys`: the choice leads to the key guide, not to the systems. `names`: what the phone calls itself. */
    constructor(shell: Shell, goal: 'systems' | 'keys' = 'systems', names: readonly string[] = []) {
        super(shell);
        this.goal = goal;
        this._hint.set_label(
            goal === 'keys'
                ? _('Choose your phone to see its keys.')
                : _('See what a phone could get. To install something, connect the phone by USB.'),
        );
        this._more.set_label(
            fmt(_('These are the first {count}. Type more to find the others.'), { count: SHOWN }),
        );
        const guess = names.find((name) => searchModels(shell.bench.models, name).length > 0);
        if (guess !== undefined) this._entry.set_text(guess);
        this.onSearch();
    }

    protected onShown(): void {
        this._entry.grab_focus();
    }

    protected onSearch(): void {
        const found = searchModels(this.shell.bench.models, this._entry.get_text());
        this._found.set_title(
            fmt(_n('{count} phone', '{count} phones', found.length), { count: found.length }),
        );
        this.rows.show(
            found
                .slice(0, SHOWN)
                .map((model) => linkRow(modelName(model), model.codename, () => this.open(model))),
        );
        this._found.set_visible(found.length > 0);
        this._more.set_visible(found.length > SHOWN);
        this._none.set_visible(found.length === 0);
    }

    private open(model: PhoneModel): void {
        if (this.goal === 'keys') this.shell.pushGuide(profileFor(model));
        else this.shell.push(new SystemsPage(this.shell, model));
    }
}
