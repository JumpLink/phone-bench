// Unpacks a checked download into the working directory.
//
// NO ARCHIVE CHOOSES A PATH. Every tool writes to its stdout or in here, and
// the bench names the one output file itself. A member called `../x` could not
// land outside even if the checks of the plan had let it through. Only a tar.gz
// with several images is unpacked under its own names, into an empty directory:
// the members are plain names the bench asks for, and what is no file is refused.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import { existsSync, lstatSync, mkdtempSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { InstallError, _, fmt } from '@phone-bench/core';
import type { ImageFile } from '@phone-bench/core';

import { locateZipMember } from '../zip.js';
import type { RangeReader } from '../zip.js';
import { requireSpace } from './download.js';
import { eachChunk, openForWriting } from './files.js';
import { messageOf } from './seams.js';
import type { SystemsContext } from './seams.js';

const UNPACK_MS = 60 * 60_000;

/** A plain relative path; a leading dash would be an option of tar. */
function requirePlainMember(member: string): void {
    const parts = member.split('/');
    if (member.startsWith('-') || parts.some((part) => part === '' || part === '.' || part === '..')) {
        throw new InstallError(fmt(_('{file} is not a plain file name'), { file: member }));
    }
}

/** What xz notes about the size of the contents. */
async function xzSize(context: SystemsContext, path: string): Promise<number> {
    const { stdout } = await context.run(['xz', '--robot', '--list', path], { timeoutMs: 60_000 });
    const totals = stdout.split('\n').find((line) => line.startsWith('totals\t'));
    return Number(totals?.split('\t')[4]) || 0;
}

/** What zstd notes about it; 0 when the file was made from a stream and does not say. */
async function zstdSize(context: SystemsContext, path: string): Promise<number> {
    const { stdout } = await context.run(['zstd', '--list', '--verbose', path], { timeoutMs: 60_000 });
    return Number(/^Decompressed Size:.*\((\d+) B\)/m.exec(stdout)?.[1]) || 0;
}

/** Reads parts of an archive on this computer. */
export const archiveReader =
    (archive: string): RangeReader =>
    async (start, end) => {
        const input = Gio.File.new_for_path(archive).read(null);
        try {
            input.seek(start, GLib.SeekType.SET, null);
            const bytes = new Uint8Array(end - start + 1);
            let filled = 0;
            while (filled < bytes.length) {
                const part = input.read_bytes(bytes.length - filled, null).toArray();
                if (part.length === 0) break;
                bytes.set(part, filled);
                filled += part.length;
            }
            return bytes.subarray(0, filled);
        } finally {
            input.close(null);
        }
    };

/** Where a member is that the archive holds as it is, not packed. */
export async function findStored(
    archive: string,
    member: string,
): Promise<{ readonly start: number; readonly size: number }> {
    const { start, size, deflated } = await locateZipMember(
        archiveReader(archive),
        statSync(archive).size,
        member,
    );
    if (deflated) throw new InstallError(_('the archive is damaged'));
    return { start, size };
}

async function unzip(
    context: SystemsContext,
    archive: string,
    member: string,
    output: string,
): Promise<void> {
    const read = archiveReader(archive);
    const { start, size, deflated } = await locateZipMember(read, statSync(archive).size, member);
    requireSpace(context, size);
    const input = Gio.File.new_for_path(archive).read(null);
    input.seek(start, GLib.SeekType.SET, null);
    const stream = deflated
        ? Gio.ConverterInputStream.new(input, Gio.ZlibDecompressor.new(Gio.ZlibCompressorFormat.RAW))
        : input;
    const out = openForWriting(output);
    // A stored member has no end mark: the next one follows directly.
    let left = size;
    try {
        await eachChunk(stream, (bytes) => {
            if (deflated && bytes.length > left) throw new Error(_('the archive is damaged'));
            out.write_all(bytes.subarray(0, left), null);
            left -= Math.min(left, bytes.length);
        });
    } finally {
        out.close(null);
    }
    if (left !== 0) throw new Error(_('the archive is damaged'));
}

/** Unpacks `archive` into the new file `output`. For a tar.gz there is `unpackTogether`. */
export async function unpackFile(
    context: SystemsContext,
    { name, unpack }: Pick<ImageFile, 'name' | 'unpack'>,
    archive: string,
    output: string,
): Promise<void> {
    if (unpack === undefined) return;
    const run = async (argv: readonly string[]): Promise<void> => {
        const result = await context.run(argv, { stdoutPath: output, timeoutMs: UNPACK_MS });
        if (!result.ok) throw new Error(result.stderr.trim().slice(-300));
    };
    if ('member' in unpack) requirePlainMember(unpack.member);
    try {
        switch (unpack.kind) {
            case 'xz':
                requireSpace(context, await xzSize(context, archive));
                await run(['xz', '--decompress', '--stdout', '--format=xz', archive]);
                break;
            case 'zstd':
                requireSpace(context, await zstdSize(context, archive));
                await run(['zstd', '--decompress', '--stdout', '--quiet', '--long=31', archive]);
                break;
            case 'zip':
                await unzip(context, archive, unpack.member, output);
                break;
            case 'tar.xz':
                // One member is never larger than the whole archive.
                requireSpace(context, await xzSize(context, archive));
                // Without --no-recursion a directory would come as all its files in one.
                await run([
                    'tar',
                    '--extract',
                    '--to-stdout',
                    '--xz',
                    '--occurrence=1',
                    '--no-recursion',
                    '--file',
                    archive,
                    '--',
                    unpack.member,
                ]);
                break;
        }
    } catch (error) {
        if (error instanceof InstallError) throw error;
        throw new InstallError(
            fmt(_('{file} could not be unpacked: {error}'), {
                file: name,
                // The tools name the paths of this computer.
                error: messageOf(error).replaceAll(archive, name).replaceAll(output, name),
            }),
        );
    }
    // tar writes nothing for a link or a directory.
    if (!existsSync(output) || statSync(output).size === 0) {
        throw new InstallError(
            fmt(_('{file} could not be unpacked: {error}'), { file: name, error: _('it is empty') }),
        );
    }
}

/** Unpacks members of one tar.gz in a single pass. The answer has the path of each role. */
export async function unpackTogether(
    context: SystemsContext,
    files: readonly ImageFile[],
    archive: string,
    directory: string,
): Promise<Map<string, string>> {
    const name = files[0]?.name ?? '';
    const members = new Map<string, { readonly member: string; readonly bytes: number }>();
    for (const { role, unpack } of files) {
        if (unpack?.kind !== 'tar.gz') continue;
        requirePlainMember(unpack.member);
        members.set(role, unpack);
    }
    requireSpace(
        context,
        [...members.values()].reduce((sum, { bytes }) => sum + bytes, 0),
    );
    const target = mkdtempSync(join(directory, 'tar-'));
    const result = await context.run(
        [
            'tar',
            '--extract',
            '--gzip',
            '--occurrence=1',
            '--no-recursion',
            '--keep-old-files',
            '--no-same-owner',
            '--no-same-permissions',
            '--directory',
            target,
            '--file',
            archive,
            '--',
            ...[...members.values()].map(({ member }) => member),
        ],
        { timeoutMs: UNPACK_MS },
    );
    const broken = (error: string): InstallError =>
        new InstallError(fmt(_('{file} could not be unpacked: {error}'), { file: name, error }));
    if (!result.ok) {
        const words = result.stderr.trim().slice(-300);
        throw broken(words.replaceAll(archive, name).replaceAll(target, name));
    }
    const paths = new Map<string, string>();
    for (const [role, { member, bytes }] of members) {
        const path = join(target, member);
        const state = existsSync(path) ? lstatSync(path) : undefined;
        if (state?.isFile() !== true || state.size !== bytes) throw broken(_('the archive is damaged'));
        paths.set(role, path);
    }
    return paths;
}
