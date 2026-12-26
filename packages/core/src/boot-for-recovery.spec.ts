import { describe, expect, it } from '@gjsify/unit';

import { checkBootImage, openBootImage, recoveryFromBoot } from './index.js';
import type { ImageSource } from './index.js';
import { withAvbFooter } from './porting/avb-footer.js';
import type { Piece } from './porting/avb-footer.js';
import { concatBytes, hex, sha1, utf8 } from './xiaomi/digest.js';

const PAGE = 4096;
const PARTITION = 32 * PAGE;
const hashes = {
    sha1: (pieces: readonly Uint8Array[]) => sha1(concatBytes(...pieces)),
    /** Stands for SHA-256, which this package has only as a promise. */
    sha256: (pieces: readonly Uint8Array[]) => concatBytes(sha1(concatBytes(...pieces)), new Uint8Array(12)),
};

const source = (data: Uint8Array): ImageSource => ({
    bytes: data.length,
    read: (at, length) => {
        if (at < 0 || at + length > data.length) throw new Error('outside of the image');
        return data.slice(at, at + length);
    },
});

/** A device tree without content: only its root. */
function tree(): Uint8Array {
    const bytes = new Uint8Array(56);
    const view = new DataView(bytes.buffer);
    [0xd00dfeed, 56, 40, 56, 0, 17, 0, 0, 0, 0, 1, 0, 2, 9].forEach((value, at) =>
        view.setUint32(at * 4, value),
    );
    return bytes;
}

/** An image of the partition \`dtbo\`: one overlay, then what fills the partition. */
function dtbo(): Uint8Array {
    const data = new Uint8Array(PAGE * 2).fill(0xee);
    const view = new DataView(data.buffer);
    [0xd7b7ab1e, 120, 32, 32, 1, 32, PAGE, 0, 56, 64].forEach((value, at) => view.setUint32(at * 4, value));
    data.set(tree(), 64);
    return data;
}

const word = (value: number): Uint8Array => {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value, true);
    return bytes;
};

interface Shape {
    readonly version?: number;
    readonly own?: number;
    readonly tail?: Uint8Array;
}

function boot({ version = 2, own = 0, tail = new Uint8Array() }: Shape = {}): Uint8Array {
    const parts: Uint8Array[] = [
        new Uint8Array(6000).fill(7),
        new Uint8Array(5000).fill(6),
        new Uint8Array(),
    ];
    if (version > 0) parts.push(new Uint8Array(own).fill(5));
    if (version > 1) parts.push(tree());
    const header = new Uint8Array(PAGE);
    const view = new DataView(header.buffer);
    header.set(utf8('ANDROID!'));
    view.setUint32(36, PAGE, true);
    view.setUint32(40, version, true);
    const whole: Uint8Array[] = [header];
    let at = PAGE;
    parts.forEach((part, index) => {
        view.setUint32([8, 16, 24, 1632, 1648][index] ?? 0, part.length, true);
        if (index === 3 && own > 0) view.setBigUint64(1636, BigInt(at), true);
        const fill = new Uint8Array(-part.length & (PAGE - 1));
        whole.push(part, fill);
        at += part.length + fill.length;
    });
    header.set(sha1(concatBytes(...parts.flatMap((part) => [part, word(part.length)]))), 576);
    return concatBytes(...whole, tail);
}

function written(bytes: number, pieces: readonly Piece[]): Uint8Array {
    const file = new Uint8Array(bytes);
    for (const piece of pieces) file.set(piece.bytes, piece.at);
    return file;
}

const refusal = (image: Uint8Array, bytes = PARTITION, overlays = dtbo()): string => {
    try {
        recoveryFromBoot(source(image), source(overlays), bytes, hashes);
        return '';
    } catch (error) {
        return (error as Error).message;
    }
};

export default async () => {
    await describe('an image for recovery out of a boot image', async () => {
        await it('brings the overlays, a hash that fits and a footer at the end of the partition', async () => {
            const original = boot();
            const made = recoveryFromBoot(source(original), source(dtbo()), PARTITION, hashes);
            const image = written(made.bytes, made.pieces);
            expect([image.length, made.overlays, made.fits]).toStrictEqual([PARTITION, 1, true]);
            const view = new DataView(image.buffer);
            // The kernel and the ramdisk keep their places; the dtbo comes behind them without its padding.
            const place = PAGE * 5;
            expect(hex(image.slice(PAGE, place))).toBe(hex(original.slice(PAGE, place)));
            expect([view.getUint32(1632, true), Number(view.getBigUint64(1636, true))]).toStrictEqual([
                120,
                place,
            ]);
            expect(hex(image.slice(place, place + 120))).toBe(hex(dtbo().slice(0, 120)));
            expect(hex(image.slice(place + PAGE, place + PAGE + 56))).toBe(hex(tree()));
            const parts = [
                image.slice(PAGE, PAGE + 6000),
                image.slice(PAGE * 3, PAGE * 3 + 5000),
                new Uint8Array(),
                dtbo().slice(0, 120),
                tree(),
            ];
            const hash = sha1(concatBytes(...parts.flatMap((part) => [part, word(part.length)])));
            expect(hex(image.slice(576, 596))).toBe(hex(hash));
            const opened = openBootImage(source(image));
            expect([opened.avbFooter, opened.recoveryDtbo]).toStrictEqual([true, true]);
            expect(checkBootImage(opened, { partition: 'recovery' })).toStrictEqual([]);
        });

        await it('has the footer avbtool writes', async () => {
            const image = new Uint8Array(8192).fill(120);
            const salt = new Uint8Array([1, 2, 3, 4, 5]);
            const digest = new Uint8Array(
                await crypto.subtle.digest('SHA-256', new Uint8Array([...salt, ...image])),
            );
            const file = written(
                131072,
                withAvbFooter(image, 'recovery', 131072, salt, () => digest),
            );
            // From \`avbtool add_hash_footer --algorithm NONE\` 1.4.0, with the name of this tool in place of its own.
            expect(hex(sha1(file))).toBe('5639041645d9ffd1cc86365cd3e946967657e040');
        });

        await it('takes a boot image with a signature, and loses that', async () => {
            const footer = new Uint8Array(PAGE);
            footer.set(utf8('AVBf'), PAGE - 64);
            const signed = boot({ tail: concatBytes(utf8('AVB0'), new Uint8Array(PAGE - 4), footer) });
            const made = (image: Uint8Array): string =>
                hex(
                    sha1(
                        concatBytes(
                            ...recoveryFromBoot(source(image), source(dtbo()), PARTITION, hashes).pieces.map(
                                ({ bytes }) => bytes,
                            ),
                        ),
                    ),
                );
            expect(made(signed)).toBe(made(boot()));
        });

        await it('is refused when it could not start there', async () => {
            expect(refusal(boot())).toBe('');
            expect(refusal(boot({ version: 1 }))).toBe('');
            expect(refusal(boot({ version: 0 }))).toContain('version 0');
            expect(refusal(boot({ own: 100 }))).toContain('dtbo of its own');
            expect(refusal(boot({ tail: utf8('something else') }))).toContain('not repacked');
            const changed = boot();
            changed[PAGE] = 1;
            expect(refusal(changed)).toContain('not repacked');
            expect(refusal(boot(), PAGE * 8)).toContain('the recovery partition has 32768');
            expect(refusal(boot(), 5000)).toContain('4096 divides');
            expect(refusal(boot(), PARTITION, new Uint8Array(PAGE))).toContain('no dtbo image');
        });
    });
};
