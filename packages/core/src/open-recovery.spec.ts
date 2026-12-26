import { describe, expect, it } from '@gjsify/unit';

import { eraseLines, openBootImage, openRecoveryImage, readUpdater, updaterCommand } from './index.js';
import type { ImageSource, Packing } from './index.js';
import { concatBytes, fromUtf8, hex, sha1, utf8 } from './xiaomi/digest.js';

const PAGE = 4096;
const KEY = `${'A'.repeat(700)} me@example`;
const PROPS = 'ro.secure=1\nro.debuggable=0\nro.force.debuggable=0\nro.adb.secure=1\n';
const TABLE = [
    '# a table',
    '/dev/block/by-name/metadata /metadata ext4 noatime wait,formattable',
    '/dev/block/by-name/userdata /data f2fs noatime latemount,wait,formattable,quota',
].join('\n');

const source = (data: Uint8Array): ImageSource => ({
    bytes: data.length,
    read: (at, length) => {
        if (at < 0 || at + length > data.length) throw new Error('outside of the image');
        return data.slice(at, at + length);
    },
});

const word = (value: number): Uint8Array => {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value, true);
    return bytes;
};
const valueAt = (data: Uint8Array, at: number): number =>
    new DataView(data.buffer, data.byteOffset).getUint32(at, true);

/** Stands for gzip: the mark, the length and the bytes, one member behind the other. */
const packing: Packing = {
    gzip: (bytes) => concatBytes(new Uint8Array([0x1f, 0x8b]), word(bytes.length), bytes),
    gunzip: (bytes) => {
        const members: Uint8Array[] = [];
        for (let at = 0; at < bytes.length;) {
            const size = valueAt(bytes, at + 2);
            members.push(bytes.slice(at + 6, at + 6 + size));
            at += 6 + size;
        }
        return concatBytes(...members);
    },
    sha1: (pieces) => sha1(concatBytes(...pieces)),
};

type Files = Readonly<Record<string, string | { readonly link: string }>>;

function archive(files: Files): Uint8Array {
    const fill = (bytes: Uint8Array): Uint8Array => concatBytes(bytes, new Uint8Array(-bytes.length & 3));
    const entry = (name: string, mode: number, content: string): Uint8Array => {
        const fields = [1, mode, 0, 0, 1, 0, content.length, 0, 0, 0, 0, name.length + 1, 0];
        const head = `070701${fields.map((one) => one.toString(16).padStart(8, '0')).join('')}${name}\0`;
        return concatBytes(fill(utf8(head)), fill(utf8(content)));
    };
    return concatBytes(
        ...Object.entries(files).map(([name, content]) =>
            typeof content === 'string'
                ? entry(name, 0o100644, content)
                : entry(name, 0o120644, content.link),
        ),
        entry('TRAILER!!!', 0, ''),
        new Uint8Array(20),
    );
}

/** The files as the kernel leaves them: archive by archive, the later one wins. */
function unpacked(ramdisk: Uint8Array): Map<string, string> {
    const bytes = packing.gunzip(ramdisk);
    const files = new Map<string, string>();
    for (let at = 0; at < bytes.length;) {
        if (bytes[at] === 0) {
            at += 1;
            continue;
        }
        const field = (index: number): number =>
            Number.parseInt(fromUtf8(bytes.slice(at + 6 + index * 8, at + 14 + index * 8)), 16);
        const start = (at + 110 + field(11) + 3) & ~3;
        const name = fromUtf8(bytes.slice(at + 110, at + 109 + field(11)));
        files.set(name, `${field(1).toString(8)} ${fromUtf8(bytes.slice(start, start + field(6)))}`);
        at = (start + field(6) + 3) & ~3;
    }
    return files;
}

interface Shape {
    readonly version?: number;
    readonly files?: Files;
    readonly ramdisk?: Uint8Array;
    readonly dtbo?: number;
    readonly tail?: Uint8Array;
    readonly page?: number;
}

const FILES: Files = {
    init: 'the program',
    adb_keys: { link: '/product/etc/security/adb_keys' },
    'prop.default': PROPS,
    'system/etc/recovery.fstab': TABLE,
};

function recovery({ version = 2, files = FILES, ramdisk, dtbo = 5000, tail, page = PAGE }: Shape = {}) {
    const kernel = new Uint8Array(6000).fill(7);
    const disk = ramdisk ?? packing.gzip(archive(files));
    const parts = [kernel, disk, new Uint8Array()];
    if (version > 0) parts.push(new Uint8Array(dtbo).fill(8));
    if (version > 1) parts.push(new Uint8Array(3000).fill(9));
    const header = new Uint8Array(page);
    const view = new DataView(header.buffer);
    header.set(utf8('ANDROID!'));
    const sizes = [8, 16, 24, 1632, 1648];
    const whole: Uint8Array[] = [header];
    let at = page;
    parts.forEach((part, index) => {
        if (index === 3 && dtbo > 0) view.setBigUint64(1636, BigInt(at), true);
        view.setUint32(sizes[index] ?? 0, part.length, true);
        const fill = new Uint8Array(-part.length & (page - 1));
        whole.push(part, fill);
        at += part.length + fill.length;
    });
    if (version > 2) view.setUint32(12, disk.length, true);
    view.setUint32(36, page, true);
    view.setUint32(40, version, true);
    header.set(sha1(concatBytes(...parts.flatMap((part) => [part, word(part.length)]))), 576);
    return concatBytes(...whole, tail ?? new Uint8Array());
}

const open = (shape?: Shape, key = KEY) => openRecoveryImage(source(recovery(shape)), key, packing);

const refusal = (shape: Shape, key?: string): string => {
    try {
        open(shape, key);
        return '';
    } catch (error) {
        return (error as Error).message;
    }
};

/** The parts by the sizes in the header, as a bootloader finds them. */
function partsOf(image: Uint8Array): { sizes: number[]; places: number[]; parts: Uint8Array[] } {
    const version = valueAt(image, 40);
    const page = valueAt(image, 36);
    const sizes = [8, 16, 24, ...(version > 0 ? [1632] : []), ...(version > 1 ? [1648] : [])].map((at) =>
        valueAt(image, at),
    );
    const places: number[] = [];
    let at = page;
    for (const size of sizes) {
        places.push(at);
        at += Math.ceil(size / page) * page;
    }
    return {
        sizes,
        places,
        parts: sizes.map((size, index) => image.slice(places[index], (places[index] ?? 0) + size)),
    };
}

/** What a signed image has behind its parts, up to the end of the partition. */
const avb = (() => {
    const tail = new Uint8Array(3 * PAGE);
    tail.set(utf8('AVB0'));
    tail.set(utf8('AVBf'), tail.length - 64);
    return tail;
})();

export default async () => {
    await describe('an opened recovery', async () => {
        await it('lets in the one key as root, and changes nothing else', async () => {
            for (const version of [0, 1, 2]) {
                for (const page of [2048, 4096]) {
                    const before = partsOf(recovery({ version, page }));
                    const { image, erasable } = open({ version, page });
                    const after = partsOf(image);
                    expect(erasable).toStrictEqual(['userdata', 'metadata']);
                    before.parts.forEach((part, index) => {
                        if (index !== 1) expect(hex(after.parts[index]!)).toBe(hex(part));
                    });
                    const disk = after.parts[1]!;
                    // The original comes first and is untouched.
                    expect(hex(disk.slice(0, before.sizes[1]))).toBe(hex(before.parts[1]!));
                    const files = unpacked(disk);
                    expect(files.get('prop.default')).toBe(
                        `100644 ${PROPS.replace('ro.debuggable=0', 'ro.debuggable=1')}`,
                    );
                    expect(files.get('adb_keys')).toBe(`100644 ${KEY}\n`);
                    expect(files.get('init')).toBe('100644 the program');
                    if (version > 0) expect(valueAt(image, 1636)).toBe(after.places[3]);
                    const hash = sha1(
                        concatBytes(...after.parts.flatMap((part) => [part, word(part.length)])),
                    );
                    expect(hex(image.slice(576, 608))).toBe(`${hex(hash)}${'0'.repeat(24)}`);
                    expect(openBootImage(source(image)).ramdiskBytes).toBe(disk.length);
                }
            }
        });

        await it('drops the signature an unlocked bootloader does not ask for, and refuses others', async () => {
            expect(hex(sha1(open({ tail: avb }).image))).toBe(hex(sha1(open().image)));
            expect(hex(sha1(open({ tail: new Uint8Array(9000) }).image))).toBe(hex(sha1(open().image)));
            expect(refusal({ tail: utf8('SEANDROIDENFORCE') })).toContain('signed or built');
            expect(refusal({ tail: concatBytes(utf8('AVB0'), new Uint8Array(200)) })).toContain(
                'signed or built',
            );
        });

        await it('is refused when the bench reads its layout wrong', async () => {
            const image = recovery();
            image[600 - 24] = (image[576] ?? 0) ^ 1;
            let said = '';
            try {
                openRecoveryImage(source(image), KEY, packing);
            } catch (error) {
                said = (error as Error).message;
            }
            expect(said).toContain('signed or built');
            expect(refusal({ version: 3 })).toContain('versions 0 to 2');
            expect(refusal({ ramdisk: new Uint8Array([2, 0x21, 0x4c, 0x18, 0, 0]) })).toContain('gzip');
        });

        await it('is refused when it would stay closed, or open for everybody', async () => {
            const props = (text: string | { link: string }): Shape => ({
                files: { ...FILES, 'prop.default': text },
            });
            expect(refusal({ files: { init: '' } })).toContain('prop.default');
            expect(refusal(props('ro.adb.secure=1\n'))).toContain('prop.default');
            expect(refusal(props('# ro.debuggable=0\nro.adb.secure=1\n'))).toContain('prop.default');
            expect(refusal(props({ link: 'default.prop' }))).toContain('prop.default');
            expect(refusal(props('ro.debuggable=0\n'))).toContain('everybody');
            expect(refusal(props('ro.debuggable=0\nro.adb.secure=1\nro.adb.secure=0\n'))).toContain(
                'everybody',
            );
            expect(refusal({}, `${KEY}\n${KEY}`)).toContain('key');
            expect(refusal({}, '-----BEGIN PRIVATE KEY-----')).toContain('key');
        });

        await it('says which data the system formats by itself', async () => {
            const table = (text: string): readonly string[] | undefined =>
                open({ files: { ...FILES, 'system/etc/recovery.fstab': text } }).erasable;
            const data = '/dev/block/by-name/userdata /data f2fs noatime wait,formattable';
            expect(table(data)).toStrictEqual(['userdata']);
            expect(table(data.replace(',formattable', ''))).toBeUndefined();
            // One of two lines without the word: which of them counts is not known here.
            expect(table(`${data}\n${data.replace(',formattable', '')}`)).toBeUndefined();
            expect(table(`${data}\n/dev/block/by-name/metadata /metadata ext4 a wait`)).toBeUndefined();
            expect(table('')).toBeUndefined();
            expect(open({ files: { 'prop.default': PROPS } }).erasable).toBeUndefined();
        });
    });

    await describe('the installer of a package', async () => {
        await it('is read by its last line, without the progress', async () => {
            const said =
                'ui_print - writing\nui_print\nset_progress 0.5\r\nprogress 1 0\nunmounting\nphone-bench: the installer ended with 0\n';
            expect(readUpdater(said)).toStrictEqual({ status: 0, lines: ['- writing', 'unmounting'] });
            const lying = 'ui_print x\nphone-bench: the installer ended with 0\nui_print no space\n';
            expect(readUpdater(lying).status).toBeUndefined();
            expect(readUpdater('').status).toBeUndefined();
            expect(readUpdater('phone-bench: the installer ended with 7').status).toBe(7);
        });

        await it('writes into a pipe, and its own status counts', async () => {
            const command = updaterCommand('/tmp/x', 'a.zip');
            expect(command).toContain('./update-binary 3 1 /tmp/x/a.zip; code=$?; echo;');
            expect(command.endsWith('$code"; } | cat')).toBe(true);
            // `su -c '…'` puts it in single quotes.
            expect(command.includes("'")).toBe(false);
        });

        await it('shows the lines about erasing', async () => {
            expect(
                eraseLines(
                    'ui_print("It ERASES the data");\n# format\nui_print("information");\nformat("f2fs", "EMMC");\nrun_program("/sbin/mke2fs");\nshow("swipe");',
                ),
            ).toStrictEqual([
                'ui_print("It ERASES the data");',
                'format("f2fs", "EMMC");',
                'run_program("/sbin/mke2fs");',
            ]);
        });
    });
};
