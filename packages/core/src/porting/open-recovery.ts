// Makes a recovery that lets in this one computer as root, to start once from memory.
//
// HOW. The kernel unpacks every archive that lies behind the first one of the ramdisk, and the later file
// wins. So the original stays as it is, and a second archive brings two files: `prop.default` with
// `ro.debuggable=1`, and `adb_keys` with the key of this computer. `ro.adb.secure` stays 1, so nobody else gets in.
//
// The archive is described in the kernel's `Documentation/driver-api/early-userspace/buffer-format.rst`.

import { _, fmt } from '../i18n.js';
import { InstallError } from '../systems/errors.js';
import { concatBytes, fromUtf8, utf8 } from '../xiaomi/digest.js';
import { bootLayout } from './boot-image.js';
import { readBootParts, writeBootParts } from './boot-parts.js';
import { damaged, textOf } from './files/image.js';
import type { ImageSource } from './files/image.js';

/** What the machine does faster than this package could. */
export interface Packing {
    readonly gunzip: (bytes: Uint8Array) => Uint8Array;
    readonly gzip: (bytes: Uint8Array) => Uint8Array;
    readonly sha1: (pieces: readonly Uint8Array[]) => Uint8Array;
}

export interface OpenedRecovery {
    readonly image: Uint8Array;
    /**
     * The partitions of the user data the system formats by itself when it finds them empty. Undefined when
     * its table does not say so: then only the recovery can erase the data.
     */
    readonly erasable?: readonly ('userdata' | 'metadata')[];
}

const PROPERTIES = 'prop.default';
const KEYS = 'adb_keys';
const TABLES = ['system/etc/recovery.fstab', 'etc/recovery.fstab'];

const ENTRY = 110;
const LAST = 'TRAILER!!!';
const REGULAR = 0o100000;

const unknownLayout = (): InstallError =>
    new InstallError(
        _('this recovery is signed or built in a way the bench does not know, so it stays closed'),
    );

interface PackedFile {
    readonly mode: number;
    readonly data: Uint8Array;
}

const padded = (bytes: number): number => Math.ceil(bytes / 4) * 4;

/** The files of all archives in a ramdisk, the later one of a name as the kernel takes it. */
function readArchives(bytes: Uint8Array): Map<string, PackedFile> {
    const files = new Map<string, PackedFile>();
    let at = 0;
    while (at < bytes.length) {
        // Zeros fill the space between two archives.
        if (bytes[at] === 0) {
            at += 1;
            continue;
        }
        if (at + ENTRY > bytes.length || !/^07070[12]$/.test(textOf(bytes.subarray(at, at + 6))))
            throw damaged();
        const field = (index: number): number => {
            const text = textOf(bytes.subarray(at + 6 + index * 8, at + 14 + index * 8));
            if (!/^[0-9a-f]{8}$/i.test(text)) throw damaged();
            return Number.parseInt(text, 16);
        };
        const [mode, size, nameSize] = [field(1), field(6), field(11)];
        const start = padded(at + ENTRY + nameSize);
        if (start + size > bytes.length) throw damaged();
        const name = textOf(bytes.subarray(at + ENTRY, at + ENTRY + nameSize));
        if (name !== LAST) {
            files.set(name.replace(/^(?:\.?\/)+/, ''), { mode, data: bytes.subarray(start, start + size) });
        }
        at = padded(start + size);
    }
    return files;
}

function writeArchive(files: ReadonlyMap<string, PackedFile>): Uint8Array {
    const entry = (name: string, { mode, data }: PackedFile, inode: number): Uint8Array => {
        const path = utf8(`${name}\0`);
        const fields = [inode, mode, 0, 0, 1, 0, data.length, 0, 0, 0, 0, path.length, 0];
        const head = utf8(
            `070701${fields.map((one) => one.toString(16).toUpperCase().padStart(8, '0')).join('')}`,
        );
        const start = padded(head.length + path.length);
        const bytes = new Uint8Array(padded(start + data.length));
        bytes.set(head);
        bytes.set(path, head.length);
        bytes.set(data, start);
        return bytes;
    };
    return concatBytes(
        ...[...files].map(([name, file], index) => entry(name, file, 900_001 + index)),
        entry(LAST, { mode: 0, data: new Uint8Array() }, 0),
    );
}

/** The properties with root for adb. Refuses a recovery that would then let in every computer. */
function openProperties(file: PackedFile | undefined): PackedFile {
    const text = file === undefined || file.mode >> 12 !== REGULAR >> 12 ? '' : fromUtf8(file.data);
    const line = /^ro\.debuggable=[01]$/gm;
    if (file === undefined || !line.test(text)) {
        throw new InstallError(
            _(
                'this recovery does not say in prop.default whether it gives root, so the bench cannot open it',
            ),
        );
    }
    const secure = text.match(/^ro\.adb\.secure=.*$/gm) ?? [];
    if (secure.length === 0 || secure.some((one) => one !== 'ro.adb.secure=1')) {
        throw new InstallError(
            _('this recovery asks no computer for its key; opened, it would let in everybody'),
        );
    }
    return { mode: file.mode, data: utf8(text.replace(line, 'ro.debuggable=1')) };
}

/** From the table of the partitions; every line for the user data has to say `formattable`. */
function erasable(files: ReadonlyMap<string, PackedFile>): OpenedRecovery['erasable'] {
    const table = TABLES.map((path) => files.get(path)).find((file) => file !== undefined);
    if (table === undefined) return undefined;
    const rows = fromUtf8(table.data)
        .split(/\r?\n/)
        .map((row) => row.trim().split(/\s+/))
        .filter(([device = '#']) => !device.startsWith('#'));
    const found: ('userdata' | 'metadata')[] = [];
    for (const [place, partition] of [
        ['/data', 'userdata'],
        ['/metadata', 'metadata'],
    ] as const) {
        const own = rows.filter(([, mount]) => mount === place);
        const good = own.every(
            ([device = '', , , , flags = '']) =>
                device.endsWith(`/${partition}`) && flags.split(',').includes('formattable'),
        );
        if (!good || (own.length === 0 && place === '/data')) return undefined;
        if (own.length > 0) found.push(partition);
    }
    return found;
}

/** Whether a recovery starts from this image, and not the system itself. */
export function isRecoveryImage(source: ImageSource, { gunzip }: Pick<Packing, 'gunzip'>): boolean {
    const ramdisk = bootLayout(source).parts.find(({ name }) => name === 'ramdisk');
    const packed = source.read(ramdisk?.at ?? 0, ramdisk?.bytes ?? 0);
    if (packed[0] !== 0x1f || packed[1] !== 0x8b) {
        throw new InstallError(
            _('the ramdisk of this image is not packed with gzip; the bench cannot read it'),
        );
    }
    const files = readArchives(gunzip(packed));
    return ['system/bin/recovery', 'sbin/recovery', PROPERTIES].some((path) => files.has(path));
}

/** `key` is one line of the public key file of adb: it alone gets in. */
export function openRecoveryImage(source: ImageSource, key: string, packing: Packing): OpenedRecovery {
    if (!/^[A-Za-z0-9+/]{600,800}={0,2}(?: [^\r\n]*)?$/.test(key)) {
        throw new InstallError(_('the public key of adb on this computer is damaged'));
    }
    const { version } = bootLayout(source);
    if (version > 2) {
        throw new InstallError(
            fmt(
                _(
                    'this recovery has version {version} of the boot image, whose parts lie in several partitions; the bench can open versions 0 to 2',
                ),
                { version },
            ),
        );
    }
    const parts = readBootParts(source, packing.sha1, unknownLayout);
    const { contents } = parts;
    const ramdisk = contents.get('ramdisk') ?? new Uint8Array();
    if (ramdisk[0] !== 0x1f || ramdisk[1] !== 0x8b) {
        throw new InstallError(
            _('the ramdisk of this recovery is not packed with gzip, so the bench cannot open it'),
        );
    }
    const files = readArchives(packing.gunzip(ramdisk));
    const added = writeArchive(
        new Map([
            [PROPERTIES, openProperties(files.get(PROPERTIES))],
            // Often a link into the system; this file takes its place.
            [KEYS, { mode: REGULAR | 0o644, data: utf8(`${key}\n`) }],
        ]),
    );
    contents.set('ramdisk', concatBytes(ramdisk, packing.gzip(added)));

    const partitions = erasable(files);
    return {
        image: writeBootParts(parts, packing.sha1),
        ...(partitions !== undefined && { erasable: partitions }),
    };
}
