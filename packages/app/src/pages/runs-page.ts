// The past installs of this computer, for a report that comes later.

import GObject from 'gi://GObject?version=2.0';

import { _, fmt } from '@phone-bench/core';

import type { Shell } from '../shell.js';
import { systemName } from '../systems-api.js';
import type { StoredRecord } from '../systems-api.js';
import { dateText, errorText, modelName } from '../text.js';
import { EmptyState } from '../widgets/empty-state.js';
import type { LinkRow } from '../widgets/link-row.js';
import { linkRow } from '../widgets/parts.js';
import { BenchPage } from './bench-page.js';
import { FeedbackPage } from './feedback-page.js';
import Template, { GTypeName, InternalChildren } from './runs-page.blp';
import type { Children } from './runs-page.blp';

GObject.type_ensure(EmptyState.$gtype);

export interface RunsPage extends Children {
    _none: EmptyState;
    _unread: EmptyState;
}
export class RunsPage extends BenchPage {
    static {
        GObject.registerClass({ GTypeName, Template, InternalChildren }, this);
    }

    constructor(shell: Shell) {
        super(shell);
        try {
            const records = shell.bench.backend.records();
            for (const stored of records) this._runs.add(this.row(stored));
            if (records.length === 0) this._states.set_visible_child(this._none);
        } catch (error) {
            this._unread.description = errorText(error);
            this._states.set_visible_child(this._unread);
        }
    }

    private row(stored: StoredRecord): LinkRow {
        const { bench } = this.shell;
        const { system, codename, version, startedAt, result } = stored.record;
        const model = bench.models.find((entry) => entry.codename === codename);
        const done = result === 'done';
        return linkRow(
            fmt(_('{system} on {phone}'), {
                system: systemName(bench, system),
                phone: model === undefined ? codename : modelName(model),
            }),
            [done ? _('Finished') : _('Failed'), version, dateText(startedAt)].join(', '),
            () => this.shell.push(new FeedbackPage(this.shell, stored)),
            done ? 'object-select-symbolic' : 'dialog-error-symbolic',
        );
    }
}
