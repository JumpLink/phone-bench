// The systems side of the bench, as the app sees it.

// MERGE: `@phone-bench/host` will export these types; import them from there then.
import type { DetectedPhone, StoredRecord, SystemsBackend } from '../../host/src/systems/api.js';
import type { PhoneModel, SystemId, SystemInfo } from '@phone-bench/core';

export type {
    DetectedPhone,
    InstallEvent,
    InstallOptions,
    OfferList,
    StoredRecord,
    SystemsBackend,
} from '../../host/src/systems/api.js';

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

/** A bench that knows no systems: the key guide works on its own. */
export const NO_SYSTEMS: Bench = {
    backend: {
        phones: async (): Promise<readonly DetectedPhone[]> => [],
        offers: async () => ({ offers: [], problems: [] }),
        plan: () => {
            throw new Error('no systems');
        },
        install: () => Promise.reject(new Error('no systems')),
        records: (): readonly StoredRecord[] => [],
    },
    models: [],
    systems: [],
    demo: false,
};
