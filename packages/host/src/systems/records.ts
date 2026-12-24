// The records of the installs on this computer. Private: they hold the serial,
// so that a report can leave it out.

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { readPrivate, writePrivate } from '../private-files.js';
import type { StoredRecord } from './api.js';
import type { SystemsContext } from './seams.js';

export function storeRecord(context: SystemsContext, stored: StoredRecord): StoredRecord {
    writePrivate(join(context.recordsRoot, `${stored.id}.json`), JSON.stringify(stored, null, 2));
    return stored;
}

/** The newest first. A file that cannot be read is left out. */
export function listRecords(context: SystemsContext): StoredRecord[] {
    if (!existsSync(context.recordsRoot)) return [];
    const records: StoredRecord[] = [];
    for (const name of readdirSync(context.recordsRoot)) {
        if (!name.endsWith('.json')) continue;
        try {
            const stored = JSON.parse(readPrivate(join(context.recordsRoot, name)) ?? '') as StoredRecord;
            if (typeof stored.record.startedAt === 'string') records.push(stored);
        } catch {
            continue;
        }
    }
    return records.sort((a, b) => b.record.startedAt.localeCompare(a.record.startedAt));
}
