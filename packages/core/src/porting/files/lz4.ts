// Unpacks one LZ4 block (https://github.com/lz4/lz4, doc/lz4_Block_format.md).

import { damaged } from './image.js';

/**
 * Fills `to` from the block. The block may hold more than fits; the rest is not needed.
 * `to` starts empty, so a block cannot point before its own start.
 */
export function unpackLz4(from: Uint8Array, to: Uint8Array): void {
    let at = 0;
    let out = 0;
    const more = (length: number): number => {
        if (length !== 15) return length;
        let sum = length;
        for (;;) {
            const next = from[at];
            if (next === undefined) throw damaged();
            at += 1;
            sum += next;
            if (next !== 255) return sum;
        }
    };
    while (out < to.length) {
        const token = from[at];
        if (token === undefined) throw damaged();
        at += 1;
        const plain = Math.min(more(token >> 4), to.length - out);
        if (at + plain > from.length) throw damaged();
        for (let end = out + plain; out < end; out += 1, at += 1) to[out] = from[at] as number;
        if (out === to.length) return;
        if (at + 2 > from.length) throw damaged();
        const back = (from[at] as number) | ((from[at + 1] as number) << 8);
        at += 2;
        if (back === 0 || back > out) throw damaged();
        const again = Math.min(more(token & 15) + 4, to.length - out);
        for (let end = out + again; out < end; out += 1) to[out] = to[out - back] as number;
    }
}
