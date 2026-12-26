import { describe, expect, it } from '@gjsify/unit';

import { checkBootImage, openBootImage, readOverlays } from './index.js';
import type { BootImage } from './index.js';

const PAGE = 4096;

/** A device tree: nodes with text properties, in the order they are given. */
type Node = { readonly [name: string]: string | Node };

function tree(root: Node): Uint8Array {
    const words: number[] = [];
    const names: string[] = [];
    const put = (...values: number[]): void => void words.push(...values);
    const put32 = (value: number): void =>
        put((value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255);
    const putText = (text: string): void => {
        put(...new TextEncoder().encode(text), 0);
        while (words.length % 4 !== 0) put(0);
    };
    const node = (name: string, content: Node): void => {
        put32(1);
        putText(name);
        const entries = Object.entries(content);
        for (const [key, value] of entries) {
            if (typeof value !== 'string') continue;
            put32(3);
            put32(value.length + 1);
            put32(names.join('').length);
            names.push(`${key}\0`);
            putText(value);
        }
        for (const [key, value] of entries) if (typeof value !== 'string') node(key, value);
        put32(2);
    };
    node('', root);
    put32(9);
    const strings = new TextEncoder().encode(names.join(''));
    const bytes = new Uint8Array(40 + words.length + strings.length);
    const view = new DataView(bytes.buffer);
    [0xd00dfeed, bytes.length, 40, 40 + words.length, 0, 17].forEach((value, at) =>
        view.setUint32(at * 4, value),
    );
    bytes.set(words, 40);
    bytes.set(strings, 40 + words.length);
    return bytes;
}

const labels = (...names: readonly string[]): Node => Object.fromEntries(names.map((name) => [name, '/']));

const source = (data: Uint8Array) => ({
    bytes: data.length,
    read: (at: number, length: number): Uint8Array => {
        if (at < 0 || at + length > data.length) throw new Error('outside of the image');
        return data.slice(at, at + length);
    },
});

interface Parts {
    readonly dtb?: Uint8Array;
    readonly appended?: Uint8Array;
    readonly efi?: boolean;
    readonly ramdisk?: number;
    readonly version?: number;
}

function bootImage({ dtb, appended, efi = false, ramdisk = 0x1000000, version = 2 }: Parts): Uint8Array {
    const kernel = new Uint8Array(6000 + (appended?.length ?? 0));
    kernel.set(new TextEncoder().encode('ARMd'), 56);
    if (efi) kernel.set([0x4d, 0x5a]);
    // Four bytes that look like a tree and are none.
    kernel.set([0xd0, 0x0d, 0xfe, 0xed], 100);
    if (appended !== undefined) kernel.set(appended, 6000);
    const data = new Uint8Array(PAGE * 8);
    const view = new DataView(data.buffer);
    const put = (at: number, value: number): void => view.setUint32(at, value, true);
    data.set(new TextEncoder().encode('ANDROID!'));
    put(8, kernel.length);
    put(12, 0x8000);
    put(16, 5000);
    put(20, ramdisk);
    put(32, 0x100);
    put(36, PAGE);
    put(40, version);
    data.set(new TextEncoder().encode('console=tty0'), 64);
    data.set(kernel, PAGE);
    if (dtb !== undefined) {
        put(1648, dtb.length);
        data.set(dtb, PAGE * 5);
    }
    return data;
}

function dtbo(...trees: readonly Uint8Array[]): Uint8Array {
    const data = new Uint8Array(PAGE * (trees.length + 1));
    const view = new DataView(data.buffer);
    [0xd7b7ab1e, data.length, 32, 32, trees.length, 32, PAGE, 0].forEach((value, at) =>
        view.setUint32(at * 4, value),
    );
    trees.forEach((one, index) => {
        view.setUint32(32 + index * 32, one.length);
        view.setUint32(36 + index * 32, PAGE * (index + 1));
        data.set(one, PAGE * (index + 1));
    });
    return data;
}

const ours = tree({ model: 'Phone', compatible: 'maker,phone', __symbols__: labels('soc', 'tlmm') });
const kinds = (image: BootImage, target: Parameters<typeof checkBootImage>[1]): string[] =>
    checkBootImage(image, target).map(({ kind }) => kind);

export default async () => {
    await describe('a boot image', async () => {
        await it('is read, with its device tree in a part of its own or behind the kernel', async () => {
            const image = openBootImage(source(bootImage({ dtb: ours })));
            expect([image.version, image.pageSize, image.kernel.form, image.commandLine]).toStrictEqual([
                2,
                PAGE,
                'Image',
                'console=tty0',
            ]);
            expect(image.trees.length).toBe(1);
            const old = openBootImage(source(bootImage({ appended: ours, version: 0 })));
            expect(old.trees.length).toBe(1);
            expect(old.trees[0]?.properties.has('model')).toBe(true);
        });

        await it('is refused when it is something else or cut off', async () => {
            const fails = (data: Uint8Array): boolean => {
                try {
                    openBootImage(source(data));
                    return false;
                } catch {
                    return true;
                }
            };
            const cut = bootImage({ dtb: ours });
            new DataView(cut.buffer).setUint32(8, 0x7fffffff, true);
            expect([fails(new Uint8Array(PAGE)), fails(new Uint8Array(9)), fails(cut)]).toStrictEqual([
                true,
                true,
                true,
            ]);
        });

        await it('has to carry the labels of the overlay the bootloader takes', async () => {
            const overlays = readOverlays(
                source(
                    dtbo(
                        tree({ model: 'Other', __fixups__: labels('nowhere') }),
                        tree({ model: 'Phone', __fixups__: labels('soc', 'tlmm') }),
                        tree({ __fixups__: labels('soc', 'panel') }),
                    ),
                ),
            );
            expect(overlays.map(({ model }) => model)).toStrictEqual(['Other', 'Phone', '']);
            const image = openBootImage(source(bootImage({ dtb: ours })));
            expect(kinds(image, { overlays, overlay: 1 })).toStrictEqual(['good']);
            const [finding] = checkBootImage(image, { overlays, overlay: 2 });
            expect(finding?.kind).toBe('stop');
            expect(finding?.text).toContain('1 labels it needs are missing: panel');
            expect(kinds(image, { overlays })).toStrictEqual([]);
        });

        await it('misses the dtbo of an image for recovery, but not beside a whole tree', async () => {
            const maker = tree({ compatible: 'qcom,chip', __symbols__: labels('soc') });
            const image = (dtb: Uint8Array): BootImage => {
                const data = bootImage({ dtb });
                data.set(new TextEncoder().encode('AVBf'), data.length - 64);
                return openBootImage(source(data));
            };
            // The dtbo partition does not count there: a label it needs stops nothing.
            const target = {
                partition: 'recovery',
                overlays: [{ index: 0, model: '', labels: ['other'] }],
                overlay: 0,
            } as const;
            const [finding, ...more] = checkBootImage(image(maker), target);
            expect([finding?.kind, more.length]).toStrictEqual(['look', 0]);
            expect(finding?.text ?? '').toContain('recovery_dtbo');
            const whole = tree({ compatible: 'maker,phone\0qcom,chip' });
            expect(kinds(image(whole), target)).toStrictEqual([]);
            expect(kinds(image(maker), { ...target, partition: 'boot' })).toStrictEqual(['stop']);
            const own = { ...image(maker), recoveryDtbo: true };
            expect(kinds(own, target)).toStrictEqual([]);
        });

        await it('misses the AVB footer only in an image for the recovery partition', async () => {
            const data = bootImage({ dtb: tree({ compatible: 'maker,phone\0qcom,chip' }) });
            const plain = openBootImage(source(data));
            data.set(new TextEncoder().encode('AVBf'), data.length - 64);
            const signed = openBootImage(source(data));
            expect(kinds(plain, { partition: 'recovery' })).toStrictEqual(['look']);
            expect(kinds(signed, { partition: 'recovery' })).toStrictEqual([]);
            expect(kinds(plain, { partition: 'boot' })).toStrictEqual([]);
            expect(kinds(plain, {})).toStrictEqual([]);
        });

        await it('is compared with the one the phone starts today', async () => {
            const own = openBootImage(source(bootImage({ dtb: ours })));
            expect(kinds(own, { own })).toStrictEqual(['good']);
            const other = openBootImage(source(bootImage({ dtb: ours, efi: true, ramdisk: 0x2000000 })));
            expect(kinds(other, { own })).toStrictEqual(['look', 'look']);
            const bare = openBootImage(source(bootImage({})));
            expect(kinds(bare, { own })).toStrictEqual(['good', 'stop']);
        });
    });
};
