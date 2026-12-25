// Reads a flattened device tree, the list of hardware a kernel gets from the bootloader.
//
// The format is in the Devicetree Specification, chapter 5. The file comes from a
// phone, so nothing in it is trusted: a wrong length ends the read with an error.

import { InstallError } from '../systems/errors.js';

const MAGIC = 0xd00dfeed;
const BEGIN = 1;
const END = 2;
const PROPERTY = 3;
const NOP = 4;
const DEEPEST = 64;
/** The specification allows 31 letters; vendors take more. Limits keep a made-up file from growing. */
const LONGEST_NAME = 256;
const MOST_PARTS = 500_000;

export interface TreeNode {
    readonly name: string;
    readonly path: string;
    readonly properties: ReadonlyMap<string, Uint8Array>;
    readonly children: readonly TreeNode[];
}

interface OpenNode extends TreeNode {
    readonly properties: Map<string, Uint8Array>;
    readonly children: OpenNode[];
}

const decoder = new TextDecoder();
const broken = (): InstallError => new InstallError('the device tree is damaged');

export function parseDeviceTree(bytes: Uint8Array): TreeNode {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const word = (at: number): number => {
        if (at < 0 || at + 4 > bytes.length) throw broken();
        return view.getUint32(at);
    };
    /** The text up to the next zero, and where that zero is. */
    const text = (at: number): [string, number] => {
        const length = bytes.subarray(at, at + LONGEST_NAME).indexOf(0);
        if (length === -1) throw broken();
        return [decoder.decode(bytes.subarray(at, at + length)), at + length];
    };
    const aligned = (at: number): number => (at + 3) & ~3;
    if (word(0) !== MAGIC) throw new InstallError('this is no device tree');
    const strings = word(12);
    const open: OpenNode[] = [];
    let at = word(8);
    for (let parts = 0; parts < MOST_PARTS; parts += 1) {
        const token = word(at);
        at += 4;
        if (token === NOP) continue;
        const parent = open.at(-1);
        if (token === BEGIN) {
            if (open.length >= DEEPEST) throw broken();
            const [name, end] = text(at);
            const path = parent === undefined ? '/' : `${parent.path === '/' ? '' : parent.path}/${name}`;
            const node: OpenNode = { name, path, properties: new Map(), children: [] };
            parent?.children.push(node);
            open.push(node);
            at = aligned(end + 1);
        } else if (token === PROPERTY && parent !== undefined) {
            const length = word(at);
            const [name] = text(strings + word(at + 4));
            const start = at + 8;
            if (start + length > bytes.length) throw broken();
            parent.properties.set(name, bytes.subarray(start, start + length));
            at = aligned(start + length);
        } else if (token === END && parent !== undefined) {
            open.pop();
            if (open.length === 0) return parent;
        } else {
            throw broken();
        }
    }
    throw broken();
}

/** The texts of a property, such as `compatible`: several, each with a zero at its end. */
export const texts = (node: TreeNode, property: string): string[] =>
    decoder
        .decode(node.properties.get(property) ?? new Uint8Array())
        .split('\0')
        .filter(Boolean);

/** Every node the kernel uses. One that is switched off takes its children with it. */
export function enabledNodes(node: TreeNode): TreeNode[] {
    const [status = 'okay'] = texts(node, 'status');
    if (status !== 'okay' && status !== 'ok') return [];
    return [node, ...node.children.flatMap(enabledNodes)];
}
