// The page's translation: core's `_()` with the German catalogue of the
// browser, where GJS's gettext does not exist.
//
// The mechanism stays the core's: every string is written as its English
// msgid, `_()` asks the registered translator, and `setCoreTranslator` decides
// which one. What is different here is only where the catalogue comes from and
// that it is typed: `de` is the catalogue, so `t()` refuses a msgid without a
// German entry at compile time.

import { _, setCoreTranslator } from '@phone-bench/core';

import { de } from './locales/de.js';

export type Language = 'en' | 'de';

/** Every msgid the page can show: the keys of the German catalogue. */
export type MessageId = keyof typeof de;

const STORAGE_KEY = 'phone-bench-language';

/** One page string: an English msgid with a German entry, through the core's `_()`. */
export function t(msgid: MessageId): string {
    return _(msgid);
}

/** Registers the catalogue for a German locale and returns the language actually used. */
export function initI18n(languages: readonly string[] = browserLanguages()): Language {
    const language: Language = languages.some(isGerman) ? 'de' : 'en';
    if (language === 'de') {
        const catalogue = de as Record<string, string>;
        setCoreTranslator({
            gettext: (msgid) => catalogue[msgid] ?? msgid,
            // The German plural rule selects the same English form as ours
            // for the two-form strings we have, and the catalogue then
            // translates that form.
            ngettext: (singular, plural, n) => {
                const msgid = n === 1 ? singular : plural;
                return catalogue[msgid] ?? msgid;
            },
        });
    } else {
        setCoreTranslator(null);
    }
    return language;
}

/** Starts the page's language: `?lang=` first, then the stored choice, then the browser's. */
export function startI18n(): Language {
    const requested = requestedLanguage();
    return initI18n(requested === undefined ? browserLanguages() : [requested]);
}

export function requestedLanguage(): Language | undefined {
    if (typeof location !== 'undefined') {
        const query = new URLSearchParams(location.search).get('lang');
        if (query !== null) return languageOf(query);
    }
    if (typeof localStorage !== 'undefined') {
        const stored = localStorage.getItem(STORAGE_KEY);
        if (stored !== null) return languageOf(stored);
    }
    return undefined;
}

/** Keeps the choice for the next visit; the page reloads so every text is rebuilt. */
export function rememberLanguage(language: Language): void {
    if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, language);
}

export function browserLanguages(): readonly string[] {
    if (typeof navigator === 'undefined') return ['en'];
    const languages = navigator.languages;
    return languages !== undefined && languages.length > 0 ? languages : [navigator.language];
}

function isGerman(tag: string): boolean {
    return tag.toLowerCase().startsWith('de');
}

function languageOf(tag: string): Language {
    return isGerman(tag) ? 'de' : 'en';
}
