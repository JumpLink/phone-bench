// The saved screenshots: the newest few, under `~/.cache/phone-bench/screens`.

import GLib from 'gi://GLib';
import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { cacheDir } from '../private-files.js';

export const KEEP_SCREENS = 20;

/** Deletes the oldest pictures. Their names start with the time, so the name order is the age. */
export function pruneScreens(directory: string, keep: number = KEEP_SCREENS): void {
    const names = readdirSync(directory)
        .filter((name) => name.endsWith('.jpg'))
        .sort();
    for (const name of names.slice(0, Math.max(names.length - keep, 0))) {
        try {
            unlinkSync(join(directory, name));
        } catch {
            // Another run pruned it first.
        }
    }
}

export function saveScreen(
    data: Uint8Array,
    directory: string = join(cacheDir(), 'screens'),
    keep: number = KEEP_SCREENS,
): string {
    mkdirSync(directory, { recursive: true });
    const stamp = GLib.DateTime.new_now_local().format('%Y%m%d-%H%M%S-%f') ?? '';
    const path = join(directory, `${stamp}.jpg`);
    writeFileSync(path, data);
    pruneScreens(directory, keep);
    return path;
}
