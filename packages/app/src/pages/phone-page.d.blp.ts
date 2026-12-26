// GENERATED from phone-page.blp — do not edit. ADR 0088 says what these exports mean.
// Regenerate with `gjsify blueprint types`; `scripts/check-blueprint-sidecars.mjs` holds it.

import type Adw from 'gi://Adw?version=1';
import type GObject from 'gi://GObject?version=2.0';
import type Gtk from 'gi://Gtk?version=4.0';

/** The GtkBuilder XML this `.blp` compiles to. */
declare const xml: string;
export default xml;

/** The class `template $PhoneBenchPhonePage` defines. */
export declare const GTypeName: 'PhoneBenchPhonePage';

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
    'gone',
    'here',
    'head',
    'actions',
    'systems',
    'report',
    'shared',
    'backup',
    'capture',
    'facts',
    'state',
    'bootloader',
    'android',
    'battery',
    'help',
    'models',
    'says',
    'names',
    'naming',
    'nameless',
    'meanwhile',
    'look',
    'search',
    'thumb',
    'choose',
    'unlock',
];

/** The `_`-prefixed members GJS installs for them. Merge it into the class interface. */
export interface Children {
    _states: Gtk.Stack;
    _gone: GObject.Object;
    _here: Gtk.ScrolledWindow;
    _head: GObject.Object;
    _actions: Adw.PreferencesGroup;
    _systems: GObject.Object;
    _report: GObject.Object;
    _shared: GObject.Object;
    _backup: GObject.Object;
    _capture: GObject.Object;
    _facts: Adw.PreferencesGroup;
    _state: Adw.ActionRow;
    _bootloader: Adw.ActionRow;
    _android: Adw.ActionRow;
    _battery: Adw.ActionRow;
    _help: Adw.PreferencesGroup;
    _models: Adw.PreferencesGroup;
    _says: Adw.PreferencesGroup;
    _names: Adw.ActionRow;
    _naming: Adw.PreferencesGroup;
    _nameless: Adw.PreferencesGroup;
    _meanwhile: Adw.PreferencesGroup;
    _look: GObject.Object;
    _search: GObject.Object;
    _thumb: Adw.Clamp;
    _choose: GObject.Object;
    _unlock: GObject.Object;
}
