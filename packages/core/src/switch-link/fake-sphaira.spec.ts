// The console's side of the Sphaira exchange, for the tests of core and host.

import {
    CMD_EXPORT,
    CMD_OPEN,
    CMD_QUIT,
    PACKET_SIZE,
    RESULT_ERROR,
    RESULT_FLAG_SKIP,
    RESULT_OK,
    packPacket,
    unpackPacket,
} from './sphaira-packet.js';
import type { PacketWords, SphairaLink } from './sphaira-packet.js';
import { concatBytes, fromUtf8, utf8 } from '../xiaomi/digest.js';
import { crc32c } from './crc32c.js';

/** One end of an in-memory USB pipe. */
class PipeEnd implements SphairaLink {
    peer!: PipeEnd;
    private inbox = new Uint8Array(0);
    private closed = false;
    wake: () => void = () => undefined;

    async read(size: number): Promise<Uint8Array> {
        while (this.inbox.length < size) {
            if (this.closed) throw new Error('the other end closed the pipe');
            await new Promise<void>((resolve) => (this.wake = resolve));
        }
        const data = this.inbox.slice(0, size);
        this.inbox = this.inbox.slice(size);
        return data;
    }

    async write(data: Uint8Array): Promise<void> {
        this.peer.inbox = Uint8Array.from(concatBytes(this.peer.inbox, data));
        this.peer.wake();
    }

    async close(): Promise<void> {
        this.peer.closed = true;
        this.peer.wake();
    }
}

export function pipe(): [SphairaLink, SphairaLink] {
    const [a, b] = [new PipeEnd(), new PipeEnd()];
    a.peer = b;
    b.peer = a;
    return [a, b];
}

function must(condition: boolean, what: unknown): void {
    if (!condition) throw new Error(`unexpected answer from the host: ${JSON.stringify(what)}`);
}

/** What Sphaira's C++ side sends and expects, as read from usb_install.py and usb_export.py. */
export class FakeSphaira {
    constructor(readonly link: SphairaLink) {}

    send(...words: number[]): Promise<void> {
        return this.link.write(packPacket(...words));
    }

    async expect(): Promise<PacketWords> {
        return unpackPacket(await this.link.read(PACKET_SIZE));
    }

    async ok(): Promise<PacketWords> {
        const packet = await this.expect();
        must(packet[0] === RESULT_OK, packet);
        return packet;
    }

    async error(): Promise<void> {
        const packet = await this.expect();
        must(packet[0] === RESULT_ERROR, packet);
    }

    /** The first step of an install: the names on offer. */
    async names(): Promise<string[]> {
        await this.send(7);
        const [, length] = await this.ok();
        return fromUtf8(await this.link.read(length))
            .split('\n')
            .slice(0, -1);
    }

    /** Opens a file and pulls all of it in blocks, last block first with `reverse`. */
    async pull(index: number, block: number, reverse = false): Promise<Uint8Array> {
        await this.send(CMD_OPEN, index);
        const [, high, low] = await this.ok();
        const size = (high & 0xffff) * 0x100000000 + low;
        const starts = Array.from({ length: Math.ceil(size / block) }, (_value, i) => i * block);
        if (reverse) starts.reverse();
        const data = new Uint8Array(size);
        for (const offset of starts) {
            await this.send(0, offset, Math.min(block, size - offset));
            const [, got, checksum] = await this.ok();
            const chunk = await this.link.read(got);
            must(crc32c(chunk) === checksum, 'checksum');
            data.set(chunk, offset);
        }
        await this.send(0, 0, 0);
        await this.ok();
        return data;
    }

    /** Exports one file; what the host said to its name. */
    async push(
        name: string,
        data: Uint8Array,
        block: number,
        corruptFirst = false,
    ): Promise<'taken' | 'skipped' | 'refused'> {
        await this.send(CMD_EXPORT, utf8(name).length, data.length, 0);
        await this.ok();
        await this.link.write(utf8(name));
        const answer = await this.expect();
        if (answer[0] !== RESULT_OK) return 'refused';
        if ((answer[1] & RESULT_FLAG_SKIP) !== 0) return 'skipped';
        for (let offset = 0; offset < data.length; offset += block) {
            const chunk = data.subarray(offset, offset + block);
            const checksum = crc32c(chunk);
            if (corruptFirst && offset === 0) {
                await this.block(offset, chunk, checksum ^ 1);
                await this.error();
            }
            await this.block(offset, chunk, checksum);
            await this.ok();
        }
        await this.send(0, 0, 0, 0);
        await this.ok();
        return 'taken';
    }

    async block(offset: number, chunk: Uint8Array, checksum: number): Promise<void> {
        await this.send(0, offset, chunk.length, checksum);
        await this.ok();
        await this.link.write(chunk);
    }

    async quit(): Promise<void> {
        await this.send(CMD_QUIT);
        await this.ok();
    }
}

/** Runs the host's side against a console script; the host's failure wins over the console's. */
export async function exchange<H, C>(
    host: (link: SphairaLink) => Promise<H>,
    script: (console: FakeSphaira) => Promise<C>,
): Promise<[H, C]> {
    const [near, far] = pipe();
    const other = script(new FakeSphaira(far)).finally(() => far.close());
    other.catch(() => undefined);
    let result: H;
    try {
        result = await host(near);
    } finally {
        await near.close();
    }
    return [result, await other];
}

/** Bytes that differ from block to block. */
export const sample = (length: number): Uint8Array =>
    Uint8Array.from({ length }, (_value, i) => (i * 31 + (i >> 8) * 7) & 0xff);
