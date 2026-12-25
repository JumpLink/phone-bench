// The systems side of the bench, as the app sees it.

import type { SystemsBackend } from '@phone-bench/host';
import type { PhoneModel, SystemId, SystemInfo } from '@phone-bench/core';

export type {
    DetectedPhone,
    InstallEvent,
    SystemInstallOptions as InstallOptions,
    OfferList,
    StoredRecord,
    SystemsBackend,
} from '@phone-bench/host';

/** What the window needs to offer systems. */
export interface Bench {
    readonly backend: SystemsBackend;
    /** Every phone a system names, for the search without a phone on the cable. */
    readonly models: readonly PhoneModel[];
    /** Every system, for the name of one that is only known by its id. */
    readonly systems: readonly SystemInfo[];
    /** The phones are played. The app says so and opens no issue for a run that never was. */
    readonly demo: boolean;
}

export const systemName = ({ systems }: Bench, id: SystemId): string =>
    systems.find((system) => system.id === id)?.name ?? id;
