import { describe, expect, it } from '@gjsify/unit';

import { compareFiles, driverArea, readDriverFiles, readPayload, readTransferList } from './index.js';
import type { DriverFile } from './index.js';

const BLOCK = 4096;
const FILE = 0x8000;
const DIRECTORY = 0x4000;
const LINK = 0xa000;
const text = (words: string): Uint8Array => new TextEncoder().encode(words);

/** An image to write into; `read` counts how much a reader asks for. */
class Image {
    readonly data: Uint8Array;
    readonly view: DataView;
    asked = 0;

    constructor(blocks: number) {
        this.data = new Uint8Array(blocks * BLOCK);
        this.view = new DataView(this.data.buffer);
    }

    get bytes(): number {
        return this.data.length;
    }

    put(at: number, bytes: Uint8Array): void {
        this.data.set(bytes, at);
    }

    u16(at: number, ...values: number[]): void {
        for (const [one, value] of values.entries()) this.view.setUint16(at + one * 2, value, true);
    }

    u32(at: number, ...values: number[]): void {
        for (const [one, value] of values.entries()) this.view.setUint32(at + one * 4, value, true);
    }

    read(at: number, length: number): Uint8Array {
        if (at < 0 || at + length > this.bytes) throw new Error('outside of the image');
        this.asked += length;
        return this.data.slice(at, at + length);
    }
}

const contentOf = ({ content }: DriverFile): string =>
    content === undefined
        ? 'unread'
        : [...content()].map((piece) => new TextDecoder().decode(piece)).join('');

const listed = (files: readonly DriverFile[]): (readonly string[])[] =>
    files.map((file) => [file.path, file.link ?? contentOf(file)]);

/** An ext4 image: `etc/a` of one block and a bit, with a hole before it, and the link `l`. */
function ext4(): Image {
    const image = new Image(12);
    image.u32(1024 + 24, 2);
    image.u32(1024 + 40, 32);
    image.u16(1024 + 56, 0xef53);
    image.u32(1024 + 76, 1);
    image.u16(1024 + 88, 128);
    image.u32(BLOCK + 8, 2);
    const inode = (number: number, mode: number, bytes: number, extents: number[][]): void => {
        const at = 2 * BLOCK + (number - 1) * 128;
        image.u16(at, mode);
        image.u32(at + 4, bytes);
        image.u32(at + 32, 0x80000);
        image.u16(at + 40, 0xf30a, extents.length, 4, 0);
        for (const [one, [first = 0, count = 0, block = 0]] of extents.entries()) {
            image.u32(at + 52 + one * 12, first);
            image.u16(at + 56 + one * 12, count, 0);
            image.u32(at + 60 + one * 12, block);
        }
    };
    const directory = (block: number, entries: [string, number][]): void => {
        let at = block * BLOCK;
        for (const [one, [name, number]] of entries.entries()) {
            const length =
                one === entries.length - 1 ? (block + 1) * BLOCK - at : 8 + ((name.length + 3) & ~3);
            image.u32(at, number);
            image.u16(at + 4, length);
            image.data[at + 6] = name.length;
            image.put(at + 8, text(name));
            at += length;
        }
    };
    inode(2, DIRECTORY, BLOCK, [[0, 1, 5]]);
    directory(5, [
        ['.', 2],
        ['..', 2],
        ['etc', 11],
        ['gone', 0],
        ['l', 13],
    ]);
    inode(11, DIRECTORY, BLOCK, [[0, 1, 6]]);
    directory(6, [
        ['.', 11],
        ['a', 12],
    ]);
    inode(12, FILE, 2 * BLOCK + 3, [[1, 2, 7]]);
    image.put(7 * BLOCK, text('x'.repeat(BLOCK)));
    image.put(8 * BLOCK, text('end and more'));
    inode(13, LINK, 5, []);
    const link = 2 * BLOCK + 12 * 128;
    image.u32(link + 32, 0);
    image.put(link + 40, text('etc/a'));
    return image;
}

/** A FAT12 or FAT16 image with `image/adsp.mdt` over two clusters, a long name and a removed file. */
function fat(clusters: number, loop = false): Image {
    const image = new Image(Math.ceil(((clusters + 64) * 512) / BLOCK));
    const wide = clusters >= 4085;
    const tableSectors = wide ? 24 : 12;
    image.u16(11, 512);
    image.data[13] = 1;
    image.u16(14, 1);
    image.data[16] = 1;
    image.u16(17, 16);
    image.u16(19, 1 + tableSectors + 1 + clusters);
    image.u16(22, tableSectors);
    image.data.set([0x55, 0xaa], 510);
    const next = (cluster: number, value: number): void => {
        if (wide) image.u16(512 + cluster * 2, value);
        else {
            const at = 512 + Math.floor(cluster * 1.5);
            const old = image.view.getUint16(at, true);
            image.u16(at, cluster % 2 === 0 ? (old & 0xf000) | value : (old & 0xf) | (value << 4));
        }
    };
    const end = wide ? 0xffff : 0xfff;
    const root = 512 * (1 + tableSectors);
    const place = (cluster: number): number => root + 512 + (cluster - 2) * 512;
    const entry = (at: number, name: string, attributes: number, cluster: number, bytes: number): void => {
        image.put(at, text(name));
        image.data[at + 11] = attributes;
        image.u16(at + 26, cluster);
        image.u32(at + 28, bytes);
    };
    entry(root, 'VOLUME     ', 0x08, 0, 0);
    entry(root + 32, 'IMAGE      ', 0x10, 2, 0);
    image.data[root + 32 + 12] = 8;
    next(2, loop ? 2 : end);
    entry(place(2), '.          ', 0x10, 2, 0);
    entry(place(2) + 32, '?LD     BIN', 0x20, 9, 5);
    image.data[place(2) + 32] = 0xe5;
    // The long name `long-name.mdt` lies before the entry it belongs to.
    const long = place(2) + 64;
    image.data[long] = 0x41;
    image.data[long + 11] = 0x0f;
    for (const [one, at] of [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30].entries()) {
        image.u16(long + at, 'long-name.mdt'.charCodeAt(one));
    }
    entry(long + 32, 'LONG-N~1MDT', 0x20, 4, 515);
    next(4, 6);
    next(6, end);
    image.put(place(4), text('x'.repeat(512)));
    image.put(place(6), text('end and more'));
    entry(long + 64, 'EMPTY      ', 0x20, 0, 0);
    return image;
}

/** `length` letters x: one, then a repeat of it. */
function packed(length: number): Uint8Array {
    const rest = length - 1 - 4 - 15;
    const more = [...Array.from({ length: Math.floor(rest / 255) }, () => 255), rest % 255];
    return new Uint8Array([0x1f, 0x78, 1, 0, ...more]);
}

/** An EROFS image: `p`, packed in two blocks with the short index, and `s` right behind its inode. */
function erofs(): Image {
    const image = new Image(5);
    image.u32(1024, 0xe0f5e1e2);
    image.data[1024 + 12] = 12;
    image.u16(1024 + 14, 0);
    image.u32(1024 + 40, 1);
    image.u32(1024 + 80, 1);
    const inode = (number: number, layout: number, mode: number, bytes: number, block: number): number => {
        const at = BLOCK + number * 32;
        image.u16(at, layout << 1, 0, mode);
        image.u32(at + 8, bytes);
        image.u32(at + 16, block);
        return at + 32;
    };
    const root = inode(0, 2, DIRECTORY, 12 * 3 + 4, 0);
    for (const [one, [number, start]] of [
        [0, 36],
        [8, 37],
        [16, 39],
    ].entries()) {
        image.u32(root + one * 12, number ?? 0);
        image.u16(root + one * 12 + 8, start ?? 0);
    }
    image.put(root + 36, text('.p\0s'));
    const map = inode(8, 3, FILE, 3 * BLOCK, 0);
    // Three clusters: a start, the middle of it, and a start 100 bytes into the last one.
    image.u32(map + 8, (1 << 12) | ((2 << 12) << 16) | (1 << 16), 1);
    image.u32(map + 16, (1 << 12) | 100, 2);
    const first = packed(2 * BLOCK + 100);
    image.put(3 * BLOCK - first.length, first);
    const second = packed(BLOCK - 100);
    image.put(4 * BLOCK - second.length, second);
    image.put(inode(16, 2, FILE, 5, 0), text('short'));
    return image;
}

function tar(entries: [path: string, type: string, content: string, link?: string][]): Image {
    const image = new Image(4);
    let at = 0;
    for (const [path, type, content, link = ''] of entries) {
        image.put(at, text(path));
        image.put(at + 124, text(content.length.toString(8).padStart(11, '0')));
        image.put(at + 156, text(type));
        image.put(at + 157, text(link));
        image.put(at + 257, text('ustar'));
        image.put(at + 512, text(content));
        at += 512 + Math.ceil(content.length / 512) * 512;
    }
    return image;
}

const file = (path: string, content?: string, bytes = content?.length ?? 1): DriverFile => ({
    path,
    bytes,
    ...(content !== undefined && { content: () => [text(content.slice(0, 2)), text(content.slice(2))] }),
});

/** A field of a protocol buffer: a number, or a message. */
function field(number: number, value: number | readonly number[]): number[] {
    const varint = (left: number): number[] =>
        left < 128 ? [left] : [(left % 128) + 128, ...varint(Math.floor(left / 128))];
    return typeof value === 'number'
        ? [...varint(number * 8), ...varint(value)]
        : [...varint(number * 8 + 2), ...varint(value.length), ...value];
}

/** A payload with the partition `vendor` of two blocks: one of plain data, one of the type `second`. */
function payload(second: number, blocks = 1, start = 1): Image {
    const operation = (type: number, start: number, count: number): number[] =>
        field(8, [
            ...field(1, type),
            ...field(2, 0),
            ...field(3, 4),
            ...field(6, [...field(1, start), ...field(2, count)]),
        ]);
    const partition = [
        ...field(1, [...text('vendor')]),
        ...operation(0, 0, 1),
        ...operation(second, start, blocks),
        ...field(7, [
            ...field(1, 2 * BLOCK),
            ...field(
                2,
                Array.from({ length: 32 }, () => 0xab),
            ),
        ]),
    ];
    // Field 14 is a date the bench does not read; as a negative number it has ten bytes.
    const manifest = [...field(13, partition), 14 * 8, ...Array.from({ length: 9 }, () => 0xff), 1];
    const image = new Image(1);
    image.put(0, text('CrAU'));
    image.view.setUint32(8, 2);
    image.view.setUint32(16, manifest.length);
    image.view.setUint32(20, 3);
    image.put(24, new Uint8Array(manifest));
    return image;
}

export default async () => {
    await describe('an update package', async () => {
        await it('are read from FAT, with short and long names', async () => {
            for (const clusters of [1000, 5000]) {
                expect(listed(readDriverFiles(fat(clusters)))).toStrictEqual([
                    ['image/long-name.mdt', `${'x'.repeat(512)}end`],
                    ['image/EMPTY', ''],
                ]);
            }
            let said = '';
            try {
                readDriverFiles(fat(1000, true));
            } catch (error) {
                said = (error as Error).message;
            }
            expect(said).toContain('damaged');
        });

        await it('count the second name of a file in full, however large the tar says it is', async () => {
            const [small, bytes] = [512, 3 * 1024 ** 3];
            const head = (name: string, type: string, size: number, link = ''): Uint8Array => {
                const block = new Uint8Array(small);
                for (const [at, words] of [
                    [0, name],
                    [124, size.toString(8).padStart(11, '0')],
                    [156, type],
                    [157, link],
                    [257, 'ustar'],
                ] as const) {
                    block.set(text(words), at);
                }
                return block;
            };
            const read = (links: number): string => {
                const image = {
                    bytes: 4 * 1024 ** 3,
                    read: (at: number, length: number): Uint8Array => {
                        const second = (at - small - bytes) / small;
                        if (at < small) return head('vendor/a', '0', bytes).subarray(at, at + length);
                        return second < links
                            ? head(`vendor/${second}`, '1', 0, 'vendor/a')
                            : new Uint8Array(length);
                    },
                };
                try {
                    return String(readDriverFiles(image).length);
                } catch (error) {
                    return (error as Error).message;
                }
            };
            expect(read(9)).toBe('10');
            expect(read(10)).toContain('damaged');
        });

        await it('says where the data of a partition is and where it goes', async () => {
            const image = payload(8);
            const { blockBytes, partitions } = readPayload(image);
            const at = 24 + image.view.getUint32(16) + 3;
            expect(blockBytes).toBe(BLOCK);
            expect(partitions).toStrictEqual([
                {
                    name: 'vendor',
                    bytes: 2 * BLOCK,
                    sha256: 'ab'.repeat(32),
                    operations: [
                        { packing: 'plain', at, length: 4, to: [{ start: 0, count: 1 }] },
                        { packing: 'xz', at, length: 4, to: [{ start: 1, count: 1 }] },
                    ],
                },
            ]);
        });

        await it('that changes an older system has no operations the bench can do', async () => {
            expect(readPayload(payload(4)).partitions[0]?.operations).toBe(undefined);
        });

        await it('cannot write outside of its partition, and a damaged one ends in time', async () => {
            expect(() => readPayload(payload(8, 2))).toThrow();
            // Inside of it, but the first block twice.
            expect(() => readPayload(payload(8, 2, 0))).toThrow();
            expect(() => readPayload(new Image(1))).toThrow();
            for (let at = 0; at < 200; at += 1) {
                const image = payload(8);
                image.data[at] = (image.data[at] ?? 0) ^ 0xff;
                try {
                    for (const { bytes, operations } of readPayload(image).partitions) {
                        for (const { to } of operations ?? []) {
                            for (const { start, count } of to) {
                                expect((start + count) * 512 <= bytes + 65536).toBe(true);
                            }
                        }
                    }
                } catch (error) {
                    expect(error instanceof Error).toBe(true);
                }
            }
        });

        await it('of the older form lists its blocks', async () => {
            expect(
                readTransferList('4\n9\n0\n0\nerase 2,0,9\nnew 4,0,2,5,6\nzero 2,2,5\nnew 2,6,9\n'),
            ).toStrictEqual([
                { start: 0, count: 2 },
                { start: 5, count: 1 },
                { start: 6, count: 3 },
            ]);
            for (const bad of [
                '',
                '4\n1\n0\n0\nnew 2,0',
                '4\n1\n0\n0\nnew 2,5,1',
                '4\n1\n0\n0\nmove 2,0,1',
            ]) {
                expect(() => readTransferList(bad)).toThrow();
            }
        });
    });

    await describe('the files of a driver image', async () => {
        await it('come out of ext4, with holes and short links', async () => {
            expect(listed(readDriverFiles(ext4()))).toStrictEqual([
                ['etc/a', `${'\0'.repeat(BLOCK)}${'x'.repeat(BLOCK)}end`],
                ['l', 'etc/a'],
            ]);
        });

        await it('come out of EROFS, packed and right behind the inode', async () => {
            expect(listed(readDriverFiles(erofs()))).toStrictEqual([
                ['p', 'x'.repeat(3 * BLOCK)],
                ['s', 'short'],
            ]);
        });

        await it('come out of a tar, with long names and second names', async () => {
            const long = `vendor/${'n'.repeat(120)}`;
            const image = tar([
                ['././@LongLink', 'L', `${long}\0`],
                ['cut', '0', 'one'],
                ['././@LongLink', 'K', `${long}\0`],
                ['vendor/again', '1', ''],
                ['vendor/link', '2', '', 'there'],
            ]);
            expect(listed(readDriverFiles(image))).toStrictEqual([
                [long, 'one'],
                ['vendor/again', 'one'],
                ['vendor/link', 'there'],
            ]);
        });

        await it('cannot steer a terminal with their names', async () => {
            const [only] = readDriverFiles(tar([['vendor/\u001b[2Jx', '0', '']]));
            expect(only?.path).toBe('vendor/?[2Jx');
        });

        await it('have a size and no content in a form the bench cannot read', async () => {
            const image = erofs();
            // Zstandard in place of LZ4.
            image.data[BLOCK + 8 * 32 + 32 + 6] = 3;
            const [first] = readDriverFiles(image);
            expect([first?.bytes, first?.content]).toStrictEqual([3 * BLOCK, undefined]);
        });

        await it('end the read in time when the image is damaged', async () => {
            expect(() => readDriverFiles(new Image(1))).toThrow();
            // A directory that contains itself.
            const circle = ext4();
            circle.u32(6 * BLOCK + 12, 11);
            expect(() => readDriverFiles(circle)).toThrow();
            for (const make of [ext4, erofs]) {
                for (let at = 1024; at < 3 * BLOCK; at += 7) {
                    const image = make();
                    image.data[at] = (image.data[at] ?? 0) ^ 0xff;
                    try {
                        for (const { bytes, content } of readDriverFiles(image)) {
                            if (content !== undefined && bytes < 1e6) for (const _ of content()) continue;
                        }
                    } catch {
                        // An error is a good answer; to ask for much more than there is would be a bad one.
                    }
                    expect(image.asked < 40 * image.bytes).toBe(true);
                }
            }
        });
    });

    await describe('two sets of drivers', async () => {
        await it('are compared by content', async () => {
            const link = (path: string, to: string): DriverFile => ({ path, bytes: 0, link: to });
            const damaged: DriverFile = {
                path: 'd',
                bytes: 3,
                content: () => {
                    throw new Error('damaged');
                },
            };
            const { same, differences } = await compareFiles(
                [file('a', 'same'), file('b', 'abc'), file('c'), damaged, file('e', 'x'), link('l', 'a')],
                [
                    file('a', 'same'),
                    file('b', 'abd'),
                    file('c'),
                    file('d', 'abc'),
                    file('f', 'y'),
                    link('l', 'b'),
                ],
            );
            expect(same).toBe(1);
            expect(differences.map(({ path, change }) => `${path} ${change}`)).toStrictEqual([
                'b changed',
                'c unread',
                'd unread',
                'e only first',
                'f only second',
                'l changed',
            ]);
        });

        await it('are sorted by what the files are for', async () => {
            for (const [path, area] of [
                ['lib/modules/wlan.ko', 'kernel modules'],
                ['firmware/a640_zap.mdt', 'firmware'],
                ['lib64/hw/camera.qcom.so', 'interfaces'],
                ['lib64/libcamera.so', 'libraries'],
                ['bin/sensors.qti', 'programs'],
                ['etc/init/hw.rc', 'settings'],
                ['app/One/One.apk', 'other'],
            ] as const) {
                expect(driverArea(path)).toBe(area);
            }
        });
    });
};
