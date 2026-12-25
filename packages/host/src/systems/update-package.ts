// Takes the kernel and the drivers out of an Android update package, without a phone.
//
// `core/src/porting/payload.ts` knows the two forms of a package. What comes out of a `payload.bin` is
// checked against the hash the package names for each partition.

import { closeSync, ftruncateSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';

import { InstallError, _, fmt, imageKind, readPayload, readTransferList } from '@phone-bench/core';
import type { BlockRange, PayloadOperation, PayloadPartition } from '@phone-bench/core';

import { zipEntries } from '../zip.js';
import { requireSpace } from './download.js';
import { Sha256, hashInto } from './files.js';
import { ImageFileSource } from './image-file.js';
import type { SystemsContext } from './seams.js';
import { archiveReader, findStored, unpackFile } from './unpack.js';

const UNPACK_MS = 60 * 60_000;
const PAYLOAD = 'payload.bin';
const BLOCK = 4096;
/** A list of blocks has some kB; it is read as a whole. */
const LARGEST_LIST = 16 * 1024 * 1024;

const damaged = (): InstallError => new InstallError(_('the archive is damaged'));

/** Runs an unpacker of this computer that writes to a file. */
async function unpackWith(
    context: SystemsContext,
    argv: readonly [string, ...string[]],
    output: string,
    maxFileBytes: number,
): Promise<void> {
    let ok: boolean;
    try {
        ({ ok } = await context.run(argv, { stdoutPath: output, maxFileBytes, timeoutMs: UNPACK_MS }));
    } catch {
        throw new InstallError(fmt(_('{program} is missing on this computer'), { program: argv[0] }));
    }
    if (!ok) throw damaged();
}

/** Puts pieces one after the other into the blocks of an image. */
class BlockWriter {
    constructor(
        private readonly file: number,
        private readonly blockBytes: number,
    ) {}

    write(ranges: readonly BlockRange[], pieces: Iterable<Uint8Array>): void {
        const targets = ranges[Symbol.iterator]();
        let at = 0;
        let room = 0;
        for (let piece of pieces) {
            while (piece.length > 0) {
                if (room === 0) {
                    const next = targets.next();
                    if (next.done === true) throw damaged();
                    at = next.value.start * this.blockBytes;
                    room = next.value.count * this.blockBytes;
                    continue;
                }
                const count = writeSync(this.file, piece, 0, Math.min(piece.length, room), at);
                at += count;
                room -= count;
                piece = piece.subarray(count);
            }
        }
    }
}

const bytesOf = (ranges: readonly BlockRange[], blockBytes: number): number =>
    ranges.reduce((sum, { count }) => sum + count * blockBytes, 0);

/** Makes the image of one partition from a payload. */
async function openPartition(
    context: SystemsContext,
    payload: ImageFileSource,
    { name, bytes, sha256, operations }: PayloadPartition,
    blockBytes: number,
    directory: string,
): Promise<string> {
    if (operations === undefined) throw new InstallError(_('this update needs the system it changes'));
    // The image, and for a while its packed data and the same unpacked.
    requireSpace(context, bytes * 2 + operations.reduce((sum, { length }) => sum + length, 0));
    const path = join(directory, `${name}.img`);
    const packedPath = join(directory, 'packed');
    const plainPath = join(directory, 'plain');
    const file = openSync(path, 'wx', 0o600);
    try {
        ftruncateSync(file, bytes);
        const writer = new BlockWriter(file, blockBytes);
        const of = (packing: PayloadOperation['packing']): PayloadOperation[] =>
            operations.filter((operation) => operation.packing === packing);
        for (const { at, length, to } of of('plain')) writer.write(to, payload.pieces(at, length));
        for (const [packing, program] of [
            ['xz', 'xz'],
            ['bzip2', 'bzip2'],
        ] as const) {
            const own = of(packing);
            if (own.length === 0) continue;
            // Both programs read several packed pieces in a row as one: a run for each would take long.
            const packed = openSync(packedPath, 'w', 0o600);
            try {
                for (const { at, length } of own) {
                    for (const piece of payload.pieces(at, length)) writeSync(packed, piece);
                }
            } finally {
                closeSync(packed);
            }
            const size = own.reduce((sum, { to }) => sum + bytesOf(to, blockBytes), 0);
            await unpackWith(
                context,
                [program, '--decompress', '--stdout', packedPath],
                plainPath,
                size + BLOCK,
            );
            if (statSync(plainPath).size !== size) throw damaged();
            const plain = new ImageFileSource(plainPath);
            try {
                let at = 0;
                for (const { to } of own) {
                    const length = bytesOf(to, blockBytes);
                    writer.write(to, plain.pieces(at, length));
                    at += length;
                }
            } finally {
                plain.close();
            }
            rmSync(plainPath);
        }
    } finally {
        closeSync(file);
        for (const one of [packedPath, plainPath]) rmSync(one, { force: true });
    }
    if ((await hashInto(new Sha256(), path)).hex() !== sha256) throw damaged();
    return path;
}

async function openPayload(
    context: SystemsContext,
    archive: string,
    directory: string,
): Promise<Map<string, string>> {
    const payload = new ImageFileSource(archive, await findStored(archive, PAYLOAD));
    try {
        const { partitions, blockBytes } = readPayload(payload);
        const found = new Map<string, string>();
        for (const partition of partitions) {
            if (imageKind(partition.name) === undefined || found.has(partition.name)) continue;
            found.set(
                partition.name,
                await openPartition(context, payload, partition, blockBytes, directory),
            );
        }
        return found;
    } finally {
        payload.close();
    }
}

/** Makes the images from an older package: whole ones, and `.new.dat` files with their lists. */
async function openLists(
    context: SystemsContext,
    archive: string,
    entries: ReadonlyMap<string, number>,
    directory: string,
): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    const member = async (name: string, output: string): Promise<string> => {
        const path = join(directory, output);
        await unpackFile(context, { name, unpack: { kind: 'zip', member: name } }, archive, path);
        return path;
    };
    for (const [entry, size] of entries) {
        const image = /^(\w+)\.img$/.exec(entry)?.[1];
        if (image !== undefined && imageKind(image) !== undefined) {
            found.set(image, await member(entry, `${image}.img`));
        }
        const partition = /^(\w+)\.transfer\.list$/.exec(entry)?.[1];
        if (partition === undefined || imageKind(partition) === undefined) continue;
        if (size > LARGEST_LIST) throw damaged();
        const list = await member(entry, 'list');
        if (statSync(list).size > LARGEST_LIST) throw damaged();
        const ranges = readTransferList(readFileSync(list, 'utf8'));
        rmSync(list);
        const bytes = bytesOf(ranges, BLOCK);
        requireSpace(context, bytes * 2);
        const data = `${partition}.new.dat`;
        let plain: string;
        if (entries.has(data)) plain = await member(data, 'plain');
        else {
            const packed = await member(`${data}.br`, 'packed');
            plain = join(directory, 'plain');
            await unpackWith(context, ['brotli', '--decompress', '--stdout', packed], plain, bytes + BLOCK);
            rmSync(packed);
        }
        if (statSync(plain).size !== bytes) throw damaged();
        const path = join(directory, `${partition}.img`);
        const file = openSync(path, 'wx', 0o600);
        const source = new ImageFileSource(plain);
        try {
            new BlockWriter(file, BLOCK).write(ranges, source.pieces(0, bytes));
        } finally {
            source.close();
            closeSync(file);
        }
        rmSync(plain);
        found.set(partition, path);
    }
    return found;
}

/** The images in an update package that a capture takes. `directory` is a new one of this run. */
export async function openUpdatePackage(
    context: SystemsContext,
    archive: string,
    directory: string,
): Promise<Map<string, string>> {
    const listed = await zipEntries(archiveReader(archive), statSync(archive).size);
    const entries = new Map(listed.map(({ name, size }) => [name, size]));
    // Two members of one name: a check could look at one and the unpacking take the other.
    if (entries.size !== listed.length) throw damaged();
    const found = entries.has(PAYLOAD)
        ? await openPayload(context, archive, directory)
        : await openLists(context, archive, entries, directory);
    if (found.size === 0) throw new InstallError(_('there are no drivers in this image'));
    return found;
}
