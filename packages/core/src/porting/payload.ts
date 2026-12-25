// Reads where the partitions are in an Android update package.
//
// There are two forms. A phone with two slots gets `payload.bin` (system/update_engine, update_metadata.proto):
// a list of operations per partition, each with a piece of packed data. An older phone gets one packed file per
// partition and a `.transfer.list` that says which blocks it fills. Only a full update can be opened; one that
// changes the running system needs that system.

import { InstallError } from '../systems/errors.js';
import { type ImageSource, damaged, nameOf, viewOf } from './files/image.js';

export interface BlockRange {
    readonly start: number;
    readonly count: number;
}

export interface PayloadOperation {
    /** How the data is packed; `zeros` has none. */
    readonly packing: 'plain' | 'bzip2' | 'xz' | 'zeros';
    /** Where the data is in the payload, in bytes. */
    readonly at: number;
    readonly length: number;
    /** Where it goes in the partition. */
    readonly to: readonly BlockRange[];
}

export interface PayloadPartition {
    readonly name: string;
    readonly bytes: number;
    readonly sha256: string;
    /** Missing when this update only changes an older one. */
    readonly operations?: readonly PayloadOperation[];
}

export interface Payload {
    readonly blockBytes: number;
    readonly partitions: readonly PayloadPartition[];
}

const LARGEST_MANIFEST = 64 * 1024 * 1024;
const LARGEST_PARTITION = 32 * 1024 ** 3;
const PACKINGS: Readonly<Record<number, PayloadOperation['packing']>> = {
    0: 'plain',
    1: 'bzip2',
    6: 'zeros',
    7: 'zeros',
    8: 'xz',
};

interface Field {
    readonly number: number;
    /** Of a number; `undefined` for one above 2^53, which no size is. */
    readonly value?: number;
    readonly bytes?: Uint8Array;
}

/** The fields of a message in the format of protocol buffers. */
function* fieldsOf(message: Uint8Array): Generator<Field> {
    let at = 0;
    const varint = (): number | undefined => {
        let value = 0;
        for (let byte = 0; byte < 10; byte += 1) {
            const next = message[at];
            if (next === undefined) throw damaged();
            at += 1;
            value += (next & 0x7f) * 2 ** (7 * byte);
            if (next < 0x80) return Number.isSafeInteger(value) ? value : undefined;
        }
        throw damaged();
    };
    while (at < message.length) {
        const key = varint() ?? 0;
        const number = Math.floor(key / 8);
        const wire = key % 8;
        if (wire === 0) {
            const value = varint();
            yield { number, ...(value !== undefined && { value }) };
            continue;
        }
        const length = wire === 2 ? varint() : { 1: 8, 5: 4 }[wire];
        if (length === undefined || at + length > message.length) throw damaged();
        yield { number, bytes: message.subarray(at, at + length) };
        at += length;
    }
}

const numberIn = (message: Uint8Array, wanted: number, missing = 0): number => {
    let found = missing;
    for (const { number, value, bytes } of fieldsOf(message)) {
        if (number !== wanted) continue;
        if (value === undefined || bytes !== undefined) throw damaged();
        found = value;
    }
    return found;
};

const messagesIn = (message: Uint8Array, wanted: number): Uint8Array[] =>
    [...fieldsOf(message)].flatMap(({ number, bytes }) =>
        number === wanted && bytes !== undefined ? [bytes] : [],
    );

function operationOf(message: Uint8Array, data: number): PayloadOperation | undefined {
    const packing = PACKINGS[numberIn(message, 1)];
    if (packing === undefined) return undefined;
    return {
        packing,
        at: data + numberIn(message, 2),
        length: numberIn(message, 3),
        to: messagesIn(message, 6).map((extent) => ({
            start: numberIn(extent, 1),
            count: numberIn(extent, 2),
        })),
    };
}

/** `payload` is the file `payload.bin`, or the part of the archive that holds it. */
export function readPayload(payload: ImageSource): Payload {
    const head = viewOf(payload.read(0, 24));
    if (nameOf(payload.read(0, 4)) !== 'CrAU') throw new InstallError('this is no update package');
    const version = head.getUint32(8);
    const manifestBytes = head.getUint32(16);
    if (head.getUint32(4) !== 0 || version !== 2 || head.getUint32(12) !== 0) throw damaged();
    if (manifestBytes > LARGEST_MANIFEST) throw damaged();
    const manifest = payload.read(24, manifestBytes);
    const data = 24 + manifestBytes + head.getUint32(20);
    const blockBytes = numberIn(manifest, 3, 4096);
    if (blockBytes < 512 || blockBytes > 65536) throw damaged();
    const partitions = messagesIn(manifest, 13).map((update): PayloadPartition => {
        const [info = new Uint8Array()] = messagesIn(update, 7);
        const bytes = numberIn(info, 1);
        const hash = messagesIn(info, 2)[0];
        const operations = messagesIn(update, 8).map((operation) => operationOf(operation, data));
        const blocks = Math.ceil(bytes / blockBytes);
        if (bytes === 0 || bytes > LARGEST_PARTITION || hash?.length !== 32) throw damaged();
        const all = operations.filter((operation) => operation !== undefined);
        // Each block is written once and each piece of data is used once. More would fill the disk.
        let written = 0;
        let packed = 0;
        for (const { at, length, to } of all) {
            packed += length;
            for (const { start, count } of to) {
                written += count;
                if (start + count > blocks) throw damaged();
            }
            if (at + length > payload.bytes || packed > payload.bytes || written > blocks) throw damaged();
        }
        return {
            name: nameOf(messagesIn(update, 1)[0] ?? new Uint8Array()),
            bytes,
            sha256: [...hash].map((byte) => byte.toString(16).padStart(2, '0')).join(''),
            ...(all.length === operations.length && { operations: all }),
        };
    });
    return { blockBytes, partitions };
}

/** The blocks of 4096 bytes that a packed file of an older update fills, in its order. */
export function readTransferList(text: string): BlockRange[] {
    const [version = '', , , , ...commands] = text.trim().split('\n');
    if (!/^[1-4]$/.test(version)) throw damaged();
    // The first version has no lines about the memory it needs.
    const lines = version === '1' ? text.trim().split('\n').slice(2) : commands;
    const ranges: BlockRange[] = [];
    let written = 0;
    for (const line of lines) {
        const [command = '', list = ''] = line.split(' ');
        if (command === 'erase' || command === 'zero') continue;
        if (command !== 'new') throw new InstallError('this update needs the system it changes');
        const [count, ...borders] = list.split(',').map(Number);
        if (count !== borders.length || count % 2 !== 0 || !borders.every(Number.isSafeInteger))
            throw damaged();
        for (let one = 0; one < borders.length; one += 2) {
            const start = borders[one] ?? 0;
            const end = borders[one + 1] ?? 0;
            if (start < 0 || end <= start || end * 4096 > LARGEST_PARTITION) throw damaged();
            written += end - start;
            if (written * 4096 > LARGEST_PARTITION) throw damaged();
            ranges.push({ start, count: end - start });
        }
    }
    return ranges;
}
