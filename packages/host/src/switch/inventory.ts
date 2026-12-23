// The registered Switch assets: what `local-inventory.json` names, where it
// points and whether it is still there.
//
// WHY THE ESCAPE CHECK. The inventory is a hand-maintained JSON file in the
// data directory. One entry with `../` or an absolute path would make
// `inventory` report files outside it, and a later tool that trusts the
// record would read or write them. Every path is resolved and must stay
// under the root.

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

import { BenchError, _, fmt } from '@phone-bench/core';

import { dataDir } from '../private-files.js';

/** One asset of the inventory, with its resolved path and whether it exists. */
export interface InventoryAsset {
    readonly id: string;
    readonly kind?: string;
    readonly path: string;
    readonly absolute_path: string;
    readonly exists: boolean;
    readonly [key: string]: unknown;
}

/** The inventory as the CLI and the MCP tool return it. */
export interface InventoryRecord {
    readonly root: string;
    readonly assets: readonly InventoryAsset[];
}

/** `~/.local/share/phone-bench/switch`: the Switch side of the data directory. */
export function switchDataDir(): string {
    return join(dataDir(), 'switch');
}

/**
 * Resolves a path like Python's `Path.resolve(strict=False)`: symlinks of
 * the existing part are followed, the missing tail is kept as written.
 */
function resolveLoose(path: string): string {
    let current = resolve(path);
    const missing: string[] = [];
    for (;;) {
        try {
            return join(realpathSync(current), ...[...missing].reverse());
        } catch {
            const parent = dirname(current);
            if (parent === current) return resolve(path);
            missing.push(basename(current));
            current = parent;
        }
    }
}

/** Reads and validates `local-inventory.json`; a broken one is an error, not an empty list. */
export function loadLocalInventory(root: string = switchDataDir()): Record<string, unknown> {
    const path = join(root, 'local-inventory.json');
    let record: unknown;
    try {
        record = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
        if ((error as { code?: string }).code === 'ENOENT') {
            throw new BenchError(fmt(_('local Switch inventory not found: {path}'), { path }));
        }
        if (error instanceof SyntaxError) {
            throw new BenchError(fmt(_('invalid local Switch inventory: {path}'), { path }));
        }
        throw error;
    }
    if (typeof record !== 'object' || record === null || Array.isArray(record)) {
        throw new BenchError(fmt(_('unsupported local Switch inventory: {path}'), { path }));
    }
    const inventory = record as Record<string, unknown>;
    if (inventory.schema_version !== 1) {
        throw new BenchError(fmt(_('unsupported local Switch inventory: {path}'), { path }));
    }
    if (!Array.isArray(inventory.assets)) {
        throw new BenchError(fmt(_('local Switch inventory has no asset list: {path}'), { path }));
    }
    return inventory;
}

/** The inventory with every asset's absolute path and whether it exists. */
export function inventoryRecord(root: string = switchDataDir()): InventoryRecord {
    const resolvedRoot = resolveLoose(root);
    const record = loadLocalInventory(resolvedRoot);
    const assets = (record.assets as unknown[]).map((asset): InventoryAsset => {
        if (typeof asset !== 'object' || asset === null || Array.isArray(asset)) {
            throw new BenchError(_('invalid asset in local Switch inventory'));
        }
        const { id, path } = asset as { id?: unknown; path?: unknown };
        if (typeof id !== 'string' || typeof path !== 'string') {
            throw new BenchError(_('invalid asset in local Switch inventory'));
        }
        const target = resolve(resolvedRoot, path);
        const resolvedTarget = resolveLoose(target);
        if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + sep)) {
            throw new BenchError(fmt(_('asset path escapes the Switch data directory: {id}'), { id }));
        }
        return {
            ...(asset as Record<string, unknown>),
            id,
            path,
            absolute_path: target,
            exists: existsSync(target),
        };
    });
    return { root: resolvedRoot, assets };
}
