// GENERATED from run-buttons.blp — do not edit. ADR 0088 says what these exports mean.
// Regenerate with `gjsify blueprint types`; `scripts/check-blueprint-sidecars.mjs` holds it.

import type GObject from 'gi://GObject?version=2.0';

/** The GtkBuilder XML this `.blp` compiles to. */
declare const xml: string;
export default xml;

/** The class `template $PhoneBenchRunButtons` defines. */
export declare const GTypeName: 'PhoneBenchRunButtons';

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
export declare const InternalChildren: ['cancel', 'keys', 'stuck', 'ready', 'tell', 'report', 'again'];

/** The `_`-prefixed members GJS installs for them. Merge it into the class interface. */
export interface Children {
    _cancel: GObject.Object;
    _keys: GObject.Object;
    _stuck: GObject.Object;
    _ready: GObject.Object;
    _tell: GObject.Object;
    _report: GObject.Object;
    _again: GObject.Object;
}
