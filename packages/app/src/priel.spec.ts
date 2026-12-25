import { describe, expect, it } from '@gjsify/unit';

import type Gtk from 'gi://Gtk?version=4.0';

import { chosenPriel, pullToRefresh } from './priel.js';
import type { PrielNamespace } from './priel.js';

const child = {} as Gtk.Widget;

class PlayedView {
    refreshing = false;
    handler: (() => void) | undefined;
    constructor(readonly properties: { child: Gtk.Widget }) {}
    connect(signal: string, handler: () => void): number {
        if (signal === 'refresh-requested') this.handler = handler;
        return 1;
    }
}
const played = { RefreshView: PlayedView } as unknown as PrielNamespace;

export default async () => {
    await describe('pull to refresh', async () => {
        await it('leaves the scroller alone without Priel, or with one that has no such view', async () => {
            for (const priel of [chosenPriel(played, '0'), {}]) {
                const pull = pullToRefresh(child, () => {}, priel ?? {});
                expect(pull.widget).toBe(child);
                expect(pull.show).toBe(undefined);
            }
        });

        await it('wraps the scroller, passes the pull on and shows the refresh until it ends', async () => {
            let pulls = 0;
            const pull = pullToRefresh(child, () => pulls++, chosenPriel(played, undefined));
            const view = pull.widget as unknown as PlayedView;
            expect(view.properties.child).toBe(child);
            view.handler?.();
            expect(pulls).toBe(1);
            pull.show?.(true);
            expect(view.refreshing).toBe(true);
            pull.show?.(false);
            expect(view.refreshing).toBe(false);
        });
    });
};
