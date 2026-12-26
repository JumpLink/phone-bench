// GENERATED from shared-folders-page.blp — do not edit. ADR 0088 says what these exports mean.
// Regenerate with `gjsify blueprint types`; `scripts/check-blueprint-sidecars.mjs` holds it.

import type Adw from 'gi://Adw?version=1';
import type GObject from 'gi://GObject?version=2.0';
import type Gtk from 'gi://Gtk?version=4.0';

/** The GtkBuilder XML this `.blp` compiles to. */
declare const xml: string;
export default xml;

/** The class `template $PhoneBenchSharedFoldersPage` defines. */
export declare const GTypeName: 'PhoneBenchSharedFoldersPage';

/**
 * Every id inside the template, in source order — what `registerClass` is given.
 *
 * A MUTABLE tuple, and the `readonly` is missing for a reason that is not ours: `@girs`
 * declares `GObject.MetaInfo['InternalChildren']` as `string[]`, so a `readonly` tuple is
 * refused at the call site with TS4104 and the consumer would have to spread it — the
 * boilerplate ADR 0088 exists to remove. The tuple still pins the exact ids and arity,
 * which is the property that matters. `status/open-todos/blueprint.md` carries the
 * upstream half.
 */
export declare const InternalChildren: [
    'states',
    'working',
    'progress',
    'roomy',
    'room',
    'form',
    'notice',
    'unread',
    'pictures',
    'videos',
    'music',
    'downloads',
    'documents',
    'android',
    'rom',
    'find',
    'away',
    'take',
    'end',
    'result',
    'thumb',
    'problem',
    'save',
    'make',
    'next',
];

/** The `_`-prefixed members GJS installs for them. Merge it into the class interface. */
export interface Children {
    _states: Gtk.Stack;
    _working: Adw.StatusPage;
    _progress: Gtk.ProgressBar;
    _roomy: Gtk.ScrolledWindow;
    _room: GObject.Object;
    _form: Gtk.ScrolledWindow;
    _notice: Adw.PreferencesGroup;
    _unread: Adw.ActionRow;
    _pictures: Adw.SwitchRow;
    _videos: Adw.SwitchRow;
    _music: Adw.SwitchRow;
    _downloads: Adw.SwitchRow;
    _documents: Adw.SwitchRow;
    _android: Adw.ActionRow;
    _rom: Adw.ActionRow;
    _find: Gtk.Button;
    _away: Adw.PreferencesGroup;
    _take: Gtk.Button;
    _end: Gtk.ScrolledWindow;
    _result: GObject.Object;
    _thumb: Adw.Clamp;
    _problem: Gtk.Label;
    _save: GObject.Object;
    _make: GObject.Object;
    _next: GObject.Object;
}
