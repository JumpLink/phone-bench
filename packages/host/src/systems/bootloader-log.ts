// Fetches the log a Qualcomm bootloader keeps of its own starts (`core/src/porting/bootloader-log.ts`).
//
// Reads the phone only. The partition is copied and read here: mounting it would write to it. The copy names
// the one phone, so it is removed again, and only the cleaned logs stay.

import { rmSync } from 'node:fs';
import { join } from 'node:path';

import {
    BOOTLOADER_LOG_PARTITION,
    LARGEST_LOG_PARTITION,
    bootloaderLogFile,
    bootloaderLogStart,
    readBootloaderLogs,
} from '@phone-bench/core';
import type { BootloaderLog } from '@phone-bench/core';

import { readPrivate, writePrivate } from '../private-files.js';
import type { StoredCapture } from './api.js';
import { ImageFileSource } from './image-file.js';
import { ASK_MS, LIST, copyPartition, parsePartitions } from './partitions.js';
import type { AsRoot, Found } from './partitions.js';
import type { SystemsContext } from './seams.js';

/** The partition in the answer to `LIST`; many phones have none. */
export const findLogPartition = (stdout: string): Found | undefined =>
    parsePartitions(stdout, (name) => name === BOOTLOADER_LOG_PARTITION, LARGEST_LOG_PARTITION)[0];

export interface CopyOptions {
    readonly secrets: readonly string[];
    /** Takes out more than the core does by itself. */
    readonly clean?: (text: string) => string;
}

/** Runs `copy`, which puts the partition into a file, and stores the cleaned logs from it in `directory`. */
export async function storeBootloaderLogs(
    directory: string,
    { secrets, clean = (text) => text }: CopyOptions,
    /** Answers false when there is nothing to read. */
    copy: (path: string) => Promise<boolean>,
): Promise<BootloaderLog[]> {
    const path = join(directory, `${BOOTLOADER_LOG_PARTITION}.raw`);
    try {
        if (!(await copy(path))) return [];
        const image = new ImageFileSource(path);
        try {
            return readBootloaderLogs(image, secrets).map(({ start, text }) => {
                const log = { start, text: clean(text) };
                writePrivate(join(directory, bootloaderLogFile(log)), log.text);
                return log;
            });
        } finally {
            image.close();
        }
    } finally {
        rmSync(path, { force: true });
    }
}

/** The same over adb. Without `found` it looks for the partition itself. */
export async function fetchBootloaderLogs(
    context: SystemsContext,
    target: string,
    asRoot: AsRoot,
    directory: string,
    options: CopyOptions,
    found?: Found,
): Promise<BootloaderLog[]> {
    const list = async (): Promise<string> =>
        (await context.adb.run(['-s', target, 'shell', asRoot(LIST)], { timeoutMs: ASK_MS })).stdout;
    const partition = found ?? findLogPartition(await list());
    if (partition === undefined) return [];
    return storeBootloaderLogs(
        directory,
        options,
        async (path) => !(await copyPartition(context, target, asRoot, partition, path)).empty,
    );
}

/** The logs that lie in a capture. */
export const capturedBootloaderLogs = ({ path, capture }: StoredCapture): BootloaderLog[] =>
    capture.facts
        .flatMap((file): BootloaderLog[] => {
            const start = bootloaderLogStart(file);
            return start === undefined ? [] : [{ start, text: readPrivate(join(path, file)) ?? '' }];
        })
        .sort((a, b) => a.start - b.start);
