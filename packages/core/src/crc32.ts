// CRC-32, the checksum of a ZIP, of a PNG and of a partition table.

const TABLE = Uint32Array.from({ length: 256 }, (_unused, byte) => {
    let value = byte;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
    return value;
});

export function crc32(data: Uint8Array): number {
    let crc = ~0;
    for (const byte of data) crc = (crc >>> 8) ^ (TABLE[(crc ^ byte) & 0xff] as number);
    return ~crc >>> 0;
}
