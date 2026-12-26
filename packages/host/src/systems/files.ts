// Reading and writing large files in pieces, without holding the main loop.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const CHUNK = 1024 * 1024;

function nextChunk(input: Gio.InputStream): Promise<Uint8Array | undefined> {
    return new Promise((resolve, reject) => {
        input.read_bytes_async(CHUNK, GLib.PRIORITY_DEFAULT, null, (_source, result) => {
            try {
                const bytes = input.read_bytes_finish(result).toArray();
                resolve(bytes.length === 0 ? undefined : bytes);
            } catch (error) {
                reject(error);
            }
        });
    });
}

/** Hands every piece of a stream to `use` and closes it. */
export async function eachChunk(input: Gio.InputStream, use: (bytes: Uint8Array) => void): Promise<void> {
    try {
        for (;;) {
            const bytes = await nextChunk(input);
            if (bytes === undefined) return;
            use(bytes);
        }
    } finally {
        input.close(null);
    }
}

/** A running SHA-256. */
export class Sha256 {
    private readonly checksum = new GLib.Checksum(GLib.ChecksumType.SHA256);

    update(bytes: Uint8Array): this {
        this.checksum.update(bytes);
        return this;
    }

    /** The digest; the hash takes no more bytes afterwards. */
    hex(): string {
        return this.checksum.get_string();
    }
}

/** The digest of pieces that lie in memory, one behind the other. */
export const hashPieces =
    (type: GLib.ChecksumType) =>
    (pieces: readonly Uint8Array[]): Uint8Array => {
        const sum = new GLib.Checksum(type);
        for (const piece of pieces) if (piece.length > 0) sum.update(piece);
        return Uint8Array.from(sum.get_string().match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
    };

export const sha256Text = (text: string): string => new Sha256().update(new TextEncoder().encode(text)).hex();

/** Feeds a file into a hash. */
export async function hashInto(hash: Sha256, path: string): Promise<Sha256> {
    await eachChunk(Gio.File.new_for_path(path).read(null), (bytes) => void hash.update(bytes));
    return hash;
}

export const sha256Of = async (path: string): Promise<string> => (await hashInto(new Sha256(), path)).hex();

/** Opens a private file for writing, at its end with `append`, else empty. */
export function openForWriting(path: string, append = false): Gio.FileOutputStream {
    const file = Gio.File.new_for_path(path);
    const flags = Gio.FileCreateFlags.PRIVATE;
    return append ? file.append_to(flags, null) : file.replace(null, false, flags, null);
}
