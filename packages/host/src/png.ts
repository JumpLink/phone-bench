// A minimal PNG encoder: the bench's images are screenshots and camera
// frames, and a PNG is a handful of chunks around zlib-compressed scanlines.
//
// This is the dependency-free `imaging.encode_png` of the Python bench. It
// lives in the host because the compression comes from node:zlib; the row
// producers (BGRX, YUYV) are pure and stay in the core.

import { deflateSync } from 'node:zlib';

import { crc32 } from '@phone-bench/core';

/** One PNG chunk: length, type, data and the CRC over type and data. */
export function pngChunk(kind: string, data: Uint8Array): Uint8Array {
    const kindBytes = new TextEncoder().encode(kind);
    const chunk = new Uint8Array(12 + data.length);
    const view = new DataView(chunk.buffer);
    view.setUint32(0, data.length, false);
    chunk.set(kindBytes, 4);
    chunk.set(data, 8);

    const checked = new Uint8Array(kindBytes.length + data.length);
    checked.set(kindBytes);
    checked.set(data, kindBytes.length);
    view.setUint32(8 + data.length, crc32(checked), false);
    return chunk;
}

/**
 * A minimal 8-bit RGB PNG (IHDR, one IDAT, IEND) from row generators.
 *
 * Every row is prefixed with filter 0 ("none"): the rows are already packed
 * RGB, and a filter would only cost time on a screenshot.
 */
export function encodePng(width: number, height: number, rgbRows: Iterable<Uint8Array>): Uint8Array {
    const rows = Array.from(rgbRows);
    const raw = new Uint8Array(rows.reduce((total, row) => total + row.length + 1, 0));
    let offset = 0;
    for (const row of rows) {
        raw[offset] = 0;
        raw.set(row, offset + 1);
        offset += row.length + 1;
    }

    const header = new Uint8Array(13);
    const headerView = new DataView(header.buffer);
    headerView.setUint32(0, width, false);
    headerView.setUint32(4, height, false);
    header[8] = 8; // bit depth
    header[9] = 2; // colour type: RGB
    // compression, filter and interlace stay 0.

    const parts = [
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk('IHDR', header),
        pngChunk('IDAT', deflateSync(raw, { level: 6 })),
        pngChunk('IEND', new Uint8Array(0)),
    ];
    const png = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
    let at = 0;
    for (const part of parts) {
        png.set(part, at);
        at += part.length;
    }
    return png;
}
