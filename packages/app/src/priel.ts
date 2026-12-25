// The one place that knows Priel, the library with touch widgets.
//
// It is optional: without it, or with PHONE_BENCH_PRIEL=0, the app is whole and
// only the gesture is missing. The types here are the few members the app uses.

import type Gtk from 'gi://Gtk?version=4.0';
import Installed from 'gi://Priel?version=0&optional';

type RefreshView = Omit<Gtk.Widget, 'connect'> & {
    refreshing: boolean;
    connect(signal: 'refresh-requested', handler: () => void): number;
};

export interface PrielNamespace {
    readonly RefreshView?: new (properties: { child: Gtk.Widget }) => RefreshView;
}

export interface Pull {
    /** What goes on the page: the child itself where there is no Priel. */
    readonly widget: Gtk.Widget;
    /** Shows the refresh above the list, also one that a button started. Without Priel the page has to. */
    readonly show: ((refreshing: boolean) => void) | undefined;
}

/** `namespace` unless the person turned it off. */
export const chosenPriel = (
    namespace: PrielNamespace | undefined,
    setting: string | undefined,
): PrielNamespace | undefined => (setting === '0' ? undefined : namespace);

/** Lets a finger pull `child`, a scroller, down to refresh it. The page needs a button for the same. */
export function pullToRefresh(
    child: Gtk.Widget,
    refresh: () => void,
    priel = chosenPriel(Installed as PrielNamespace | undefined, process.env.PHONE_BENCH_PRIEL),
): Pull {
    if (priel?.RefreshView === undefined) return { widget: child, show: undefined };
    const view = new priel.RefreshView({ child });
    view.connect('refresh-requested', refresh);
    return {
        widget: view as unknown as Gtk.Widget,
        show: (refreshing) => {
            view.refreshing = refreshing;
        },
    };
}
