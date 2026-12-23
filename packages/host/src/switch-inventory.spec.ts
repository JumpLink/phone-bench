// The Switch data directory: the inventory record, without a console.
//
// WHAT IS TESTED HERE. `local-inventory.json` is a file in a temporary
// directory; nothing touches the real data directory. The cases are the
// Python prototype's inventory tests: a good record, the four broken
// shapes, and an asset path that escapes the root.

import { describe, expect, it } from '@gjsify/unit';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { inventoryRecord, loadLocalInventory } from './switch/inventory.js';

/** A root with `local-inventory.json` as given, and whatever files the test writes. */
function fixture(inventory: unknown, files: readonly string[] = []): string {
    const root = mkdtempSync(join(tmpdir(), 'phone-bench-inventory-'));
    writeFileSync(join(root, 'local-inventory.json'), JSON.stringify(inventory));
    for (const file of files) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), 'data');
    }
    return root;
}

/** The message a call throws. */
function failure(action: () => unknown): string {
    try {
        action();
    } catch (error) {
        return (error as Error).message;
    }
    return 'no error';
}

const ASSETS = {
    schema_version: 1,
    assets: [
        { id: 'hekate', kind: 'payload', path: 'payloads/hekate.bin' },
        { id: 'emummc', kind: 'backup', path: 'backups/emummc.tar.gz' },
    ],
};

export default async () => {
    await describe('the local Switch inventory', async () => {
        await it('resolves every asset and says whether it exists', () => {
            const root = fixture(ASSETS, ['payloads/hekate.bin']);
            const record = inventoryRecord(root);
            expect(record.root).toBe(realpathSync(root));
            expect(record.assets.map((asset) => asset.id)).toStrictEqual(['hekate', 'emummc']);
            expect(record.assets[0]?.exists).toBe(true);
            expect(record.assets[0]?.absolute_path).toBe(join(realpathSync(root), 'payloads/hekate.bin'));
            expect(record.assets[1]?.exists).toBe(false);
            rmSync(root, { recursive: true, force: true });
        });

        await it('keeps the other fields of an asset', () => {
            const root = fixture(ASSETS);
            expect(inventoryRecord(root).assets[0]?.kind).toBe('payload');
            rmSync(root, { recursive: true, force: true });
        });

        await it('refuses a missing inventory file', () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-inventory-'));
            expect(failure(() => loadLocalInventory(root))).toContain('local Switch inventory not found');
            rmSync(root, { recursive: true, force: true });
        });

        await it('refuses invalid JSON', () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-inventory-'));
            writeFileSync(join(root, 'local-inventory.json'), '{');
            expect(failure(() => loadLocalInventory(root))).toContain('invalid local Switch inventory');
            rmSync(root, { recursive: true, force: true });
        });

        await it('refuses an unsupported schema version', () => {
            const root = fixture({ schema_version: 2, assets: [] });
            expect(failure(() => loadLocalInventory(root))).toContain('unsupported local Switch inventory');
            rmSync(root, { recursive: true, force: true });
        });

        await it('refuses a record without an asset list', () => {
            const root = fixture({ schema_version: 1 });
            expect(failure(() => loadLocalInventory(root))).toContain('has no asset list');
            rmSync(root, { recursive: true, force: true });
        });

        await it('refuses an asset without an id or a path', () => {
            const root = fixture({ schema_version: 1, assets: [{ id: 'broken' }] });
            expect(failure(() => inventoryRecord(root))).toContain('invalid asset');
            rmSync(root, { recursive: true, force: true });
        });

        await it('refuses an asset path that escapes the data directory', () => {
            const root = fixture({
                schema_version: 1,
                assets: [{ id: 'outside', path: '../outside.bin' }],
            });
            expect(failure(() => inventoryRecord(root))).toContain(
                'asset path escapes the Switch data directory: outside',
            );
            rmSync(root, { recursive: true, force: true });
        });
    });
};
