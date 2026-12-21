import { _ } from '@phone-bench/core';

/** The language of the active catalogue (`en` without one) — picks yargs' own chrome language. */
export function uiLanguage(): string {
    // TRANSLATORS: Not shown. The language code of THIS catalogue ("de" in de.po); it selects the
    // language of the --help chrome ("Options:", "Commands:").
    return _('en');
}
