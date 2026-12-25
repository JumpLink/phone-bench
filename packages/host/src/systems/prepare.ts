// Brings the files of a release to this computer: downloaded, checked, unpacked.

import GLib from 'gi://GLib';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

import { checkFiles } from '@phone-bench/core';
import type { ImageFile } from '@phone-bench/core';

import { pidAlive } from '../jobs.js';
import { DownloadCache } from './download.js';
import type { DownloadHooks } from './download.js';
import type { SystemsContext } from './seams.js';
import { unpackFile, unpackTogether } from './unpack.js';

/** A directory for the unpacked images of this run. Those of runs that died are removed. */
export function workDirectory(context: SystemsContext): string {
    const root = join(context.cacheRoot, 'work');
    mkdirSync(root, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(root)) {
        if (!pidAlive(Number(name.split('-')[0]))) rmSync(join(root, name), { recursive: true, force: true });
    }
    const own = join(root, `${process.pid}-${GLib.uuid_string_random()}`);
    mkdirSync(own, { mode: 0o700 });
    return own;
}

/** Downloads, checks and unpacks the files into `directory`. The answer has the path of each role. */
export async function fetchFiles(
    context: SystemsContext,
    files: readonly ImageFile[],
    hooks: DownloadHooks,
    directory: string,
): Promise<Map<string, string>> {
    // Names and members can come from the index of a project, and become paths here.
    checkFiles(files);
    const { onEvent, checkCancelled } = hooks;
    const paths = await new DownloadCache(context, hooks).fetchAll(files, directory);
    for (const [index, file] of files.entries()) {
        if (file.unpack === undefined || file.unpack.kind === 'tar.gz') continue;
        checkCancelled();
        onEvent({ kind: 'unpack', file: file.name });
        const output = join(directory, `${index}.img`);
        await unpackFile(context, file, paths.get(file.role) as string, output);
        paths.set(file.role, output);
    }
    // Members of one archive come together: each run of tar would read all of it again.
    const archives = new Map<string, ImageFile[]>();
    for (const file of files) {
        if (file.unpack?.kind !== 'tar.gz') continue;
        const archive = paths.get(file.role) as string;
        archives.set(archive, [...(archives.get(archive) ?? []), file]);
    }
    for (const [archive, members] of archives) {
        checkCancelled();
        onEvent({ kind: 'unpack', file: (members[0] as ImageFile).name });
        for (const [role, path] of await unpackTogether(context, members, archive, directory)) {
            paths.set(role, path);
        }
    }
    return paths;
}
