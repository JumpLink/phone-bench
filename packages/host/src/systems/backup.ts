// Saves the partitions that exist only in this phone. Reads the phone, never writes it.
//
// PRIVATE. The files hold the IMEI and the serial. They stay on this computer, only
// their owner may read them, and nothing of them goes into a report.

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { InstallError, _, cleanText, uniqueKind } from '@phone-bench/core';
import type { BackupPart, PhoneBackup } from '@phone-bench/core';

import { readPrivate, writePrivate } from '../private-files.js';
import type { StoredBackup } from './api.js';
import {
    ASK_MS,
    LIST,
    captureId,
    copyPartition,
    parsePartitions,
    withPhone,
    withRoot,
} from './partitions.js';
import type { SeenPhone } from './phones.js';
import { messageOf } from './seams.js';
import type { SystemsContext } from './seams.js';

/** The known ones have 64 MB at most. A larger one is no data of this kind. */
const LARGEST = 256 * 1024 * 1024;
const SPARE_BYTES = 200 * 1024 * 1024;
const MANIFEST = 'backup.json';

export interface BackupOptions {
    readonly onPart?: (partition: string, index: number, count: number) => void;
    /** Throws to stop between two partitions. */
    readonly checkCancelled?: () => void;
}

/** Saves a phone the caller has leased, inside a session of adb. */
export async function saveUnique(
    context: SystemsContext,
    phone: SeenPhone,
    options: BackupOptions = {},
): Promise<StoredBackup> {
    const { facts, target } = phone;
    const { codename, createdAt, id } = captureId(phone);
    const root = context.backupsRoot;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const staging = join(root, `${id}.partial`);
    // adb names the phone by its serial when it loses it.
    const secrets = [target, facts.serial ?? ''].filter(Boolean);
    const clean = (error: unknown): string => cleanText(messageOf(error), secrets);
    return withRoot(context, phone, async (asRoot) => {
        const listed = await context.adb.run(['-s', target, 'shell', asRoot(LIST)], { timeoutMs: ASK_MS });
        const found = parsePartitions(listed.stdout, (name) => uniqueKind(name) !== undefined, LARGEST);
        if (found.length === 0) {
            throw new InstallError(_('the phone names no partition the bench knows as its own data'));
        }
        const needed = found.reduce((sum, { bytes }) => sum + bytes, SPARE_BYTES);
        if (context.freeBytes(root) < needed) {
            throw new InstallError(_('there is not enough space on this computer for the backup'));
        }
        mkdirSync(staging, { mode: 0o700 });
        try {
            const parts: BackupPart[] = [];
            const failed: { partition: string; error: string }[] = [];
            for (const [index, one] of found.entries()) {
                options.checkCancelled?.();
                options.onPart?.(one.partition, index, found.length);
                const file = join(staging, `${one.partition}.img`);
                try {
                    const copy = await copyPartition(context, target, asRoot, one, file);
                    parts.push({ ...copy, kind: uniqueKind(one.partition) ?? 'identity' });
                } catch (error) {
                    rmSync(file, { force: true });
                    failed.push({ partition: one.partition, error: clean(error) });
                }
            }
            if (parts.every(({ empty }) => empty)) {
                throw new InstallError(
                    failed[0]?.error ?? _('all partitions with data of its own are empty'),
                );
            }
            const backup: PhoneBackup = { codename, serial: facts.serial ?? '', createdAt, parts, failed };
            writePrivate(join(staging, MANIFEST), JSON.stringify(backup, null, 2));
            const path = join(root, id);
            renameSync(staging, path);
            return { id, path, backup };
        } finally {
            rmSync(staging, { recursive: true, force: true });
        }
    });
}

/** See `SystemsBackend.backup`. */
export const backupPhone = (
    context: SystemsContext,
    port: string,
    options: BackupOptions = {},
): Promise<StoredBackup> =>
    withPhone(context, port, 'phone-bench system-backup', (phone) => saveUnique(context, phone, options));

/** The newest first. A directory without a readable description is left out. */
export function listBackups({ backupsRoot }: Pick<SystemsContext, 'backupsRoot'>): StoredBackup[] {
    if (!existsSync(backupsRoot)) return [];
    const backups: StoredBackup[] = [];
    for (const id of readdirSync(backupsRoot)) {
        if (id.endsWith('.partial')) continue;
        const path = join(backupsRoot, id);
        try {
            const backup = JSON.parse(readPrivate(join(path, MANIFEST)) ?? '') as PhoneBackup;
            if (typeof backup.createdAt === 'string') backups.push({ id, path, backup });
        } catch {
            continue;
        }
    }
    return backups.sort((a, b) => b.backup.createdAt.localeCompare(a.backup.createdAt));
}

/** Whether this phone was saved before. A phone without a serial never counts as saved. */
export const isBackedUp = (
    context: Pick<SystemsContext, 'backupsRoot'>,
    serial: string | undefined,
): boolean => !!serial && listBackups(context).some(({ backup }) => backup.serial === serial);
