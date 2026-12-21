// CRC32C (Castagnoli), the checksum of Sphaira's packets and data blocks.
//
// WHY EIGHT TABLES. Every block of a game goes through here, and a byte-wise
// table is slower than the USB link. Slicing-by-8 folds eight bytes per step.

const TABLES: readonly Uint32Array[] = (() => {
    const tables = Array.from({ length: 8 }, () => new Uint32Array(256));
    const first = tables[0] as Uint32Array;
    for (let i = 0; i < 256; i += 1) {
        let c = i;
        for (let bit = 0; bit < 8; bit += 1) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
        first[i] = c;
    }
    for (let i = 0; i < 256; i += 1) {
        let c = first[i] as number;
        for (let slice = 1; slice < 8; slice += 1) {
            c = (first[c & 0xff] as number) ^ (c >>> 8);
            (tables[slice] as Uint32Array)[i] = c;
        }
    }
    return tables;
})();

/** The CRC32C of `data`; `value` is the CRC of what came before it. */
export function crc32c(data: Uint8Array, value = 0): number {
    const [t0, t1, t2, t3, t4, t5, t6, t7] = TABLES as unknown as [
        Uint32Array,
        Uint32Array,
        Uint32Array,
        Uint32Array,
        Uint32Array,
        Uint32Array,
        Uint32Array,
        Uint32Array,
    ];
    let c = ~value;
    let i = 0;
    for (const end = data.length - 7; i < end; i += 8) {
        const low =
            c ^
            ((data[i] as number) |
                ((data[i + 1] as number) << 8) |
                ((data[i + 2] as number) << 16) |
                ((data[i + 3] as number) << 24));
        c =
            (t7[low & 0xff] as number) ^
            (t6[(low >>> 8) & 0xff] as number) ^
            (t5[(low >>> 16) & 0xff] as number) ^
            (t4[low >>> 24] as number) ^
            (t3[data[i + 4] as number] as number) ^
            (t2[data[i + 5] as number] as number) ^
            (t1[data[i + 6] as number] as number) ^
            (t0[data[i + 7] as number] as number);
    }
    for (; i < data.length; i += 1) c = (t0[(c ^ (data[i] as number)) & 0xff] as number) ^ (c >>> 8);
    return ~c >>> 0;
}
