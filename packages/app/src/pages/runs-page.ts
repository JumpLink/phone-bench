// The past installs of this computer, for a report that comes later.

import GObject from 'gi://GObject?version=2.0';

import { _, fmt } from '@phone-bench/core';

import type { Shell } from '../shell.js';
import { systemName } from '../systems-api.js';
import { dateText, errorText, modelName } from '../text.js';
import { emptyState, group, linkRow } from '../widgets/parts.js';
import { BenchPage } from './bench-page.js';
import { FeedbackPage } from './feedback-page.js';

export class RunsPage extends BenchPage {
    static {
        GObject.registerClass({ GTypeName: 'PhoneBenchRunsPage' }, this);
    }

    constructor(shell: Shell) {
        super(shell, _('Past installs'));
        this.show_();
    }

    private show_(): void {
        const { backend, models } = this.shell.bench;
        try {
            const records = backend.records();
            if (records.length === 0) {
                this.view.set_content(
                    emptyState(
                        'document-open-recent-symbolic',
                        _('No installs yet'),
                        _('Every install from this computer shows up here, so that you can report it later.'),
                    ),
                );
                return;
            }
            this.showColumn(
                group(
                    _('Installs from this computer'),
                    records.map((stored) => {
                        const { system, codename, version, startedAt, result } = stored.record;
                        const model = models.find((entry) => entry.codename === codename);
                        return linkRow(
                            fmt(_('{system} on {phone}'), {
                                system: systemName(this.shell.bench, system),
                                phone: model === undefined ? codename : modelName(model),
                            }),
                            [
                                result === 'done' ? _('Finished') : _('Failed'),
                                version,
                                dateText(startedAt),
                            ].join(', '),
                            () => this.shell.push(new FeedbackPage(this.shell, stored)),
                            result === 'done' ? 'object-select-symbolic' : 'dialog-error-symbolic',
                        );
                    }),
                    _(
                        'Choose one to say how it went. A phone that has run for some days makes the best report.',
                    ),
                ),
            );
        } catch (error) {
            this.view.set_content(
                emptyState('dialog-error-symbolic', _('The list could not be read'), errorText(error)),
            );
        }
    }
}
