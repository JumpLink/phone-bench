// The page: the language, the header and one section per flow.
//
// FLOWS is the only list; a new flow shows up here without a change.

import { el } from './dom.js';
import { FLOWS } from './flows.js';
import type { Flow } from './flows.js';
import { rememberLanguage, startI18n } from './i18n.js';
import type { Language } from './i18n.js';
import { t } from './i18n.js';

/** Builds the whole page into the root element. */
export function mountPage(root: HTMLElement): void {
    const language = startI18n();
    document.documentElement.lang = language;
    root.replaceChildren(
        el('header', {
            children: [
                el('h1', { text: 'phone-bench web' }),
                el('p', { text: t('Devices on the bench, driven from the browser over WebUSB.') }),
            ],
        }),
        languageField(language),
        ...FLOWS.map(flowSection),
    );
}

function languageField(current: Language): HTMLElement {
    const select = el('select', { attrs: { id: 'language' } });
    for (const [value, label] of [
        ['en', 'English'],
        ['de', 'Deutsch'],
    ] as const) {
        const option = el('option', { text: label, attrs: { value } });
        option.selected = value === current;
        select.append(option);
    }
    // A reload rebuilds every text; the granted WebUSB devices come back
    // through getDevices(), the chosen payload file does not.
    select.addEventListener('change', () => {
        rememberLanguage(select.value === 'de' ? 'de' : 'en');
        location.reload();
    });
    return el('p', {
        class: 'language',
        children: [el('label', { text: t('Language'), attrs: { for: 'language' } }), select],
    });
}

function flowSection(flow: Flow): HTMLElement {
    const headingId = `flow-${flow.id}`;
    const body = el('div', { class: 'flow' });
    flow.mount(body);
    return el('section', {
        attrs: { 'aria-labelledby': headingId },
        children: [
            el('h2', { text: flow.title(), attrs: { id: headingId } }),
            el('p', { text: flow.summary() }),
            body,
        ],
    });
}
