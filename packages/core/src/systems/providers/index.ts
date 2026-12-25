// Every system, one file each, and the phones they name.

import type { SystemProvider } from '../provider.js';
import type { PhoneModel } from '../types.js';
import { calyxos } from './calyxos.js';
import { cheipOs } from './cheip-os.js';
import { denial } from './denial.js';
import { droidian } from './droidian.js';
import { eOs } from './e-os.js';
import { grapheneos } from './grapheneos.js';
import { iodeOs } from './iode-os.js';
import { lineageos } from './lineageos.js';
import { miui } from './miui.js';
import { mobian } from './mobian.js';
import { nura } from './nura.js';
import { omamobile } from './omamobile.js';
import { sailfishOs } from './sailfish-os.js';
import { codenameKey } from './table.js';
import type { PhoneProvider } from './table.js';
import { ubuntuTouch } from './ubuntu-touch.js';
import { vibeos } from './vibeos.js';

// The first one that knows a phone gives it its name; LineageOS has the most and the best kept ones.
const ALL: readonly PhoneProvider[] = [
    lineageos,
    eOs,
    ubuntuTouch,
    nura,
    denial,
    grapheneos,
    calyxos,
    iodeOs,
    sailfishOs,
    droidian,
    mobian,
    vibeos,
    cheipOs,
    omamobile,
    miui,
];

function mergeModels(providers: readonly PhoneProvider[]): readonly PhoneModel[] {
    const models = new Map<string, PhoneModel>();
    for (const { phones } of providers) {
        for (const { codename, vendor, name, aliases } of phones) {
            const known = models.get(codenameKey(codename));
            const all = [...(known?.aliases ?? []), ...aliases];
            // Written the same but for case it is no other name.
            const unique = new Map(all.map((alias) => [codenameKey(alias), alias]));
            unique.delete(codenameKey(codename));
            models.set(codenameKey(codename), {
                ...(known ?? { codename, vendor, name }),
                aliases: [...unique.values()],
            });
        }
    }
    return [...models.values()];
}

export const PROVIDERS: readonly SystemProvider[] = ALL;

/** Every phone a provider names, merged by codename. */
export const PHONE_MODELS: readonly PhoneModel[] = mergeModels(ALL);
