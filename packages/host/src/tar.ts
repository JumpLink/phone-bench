// One file of a tarball.
//
// The openiBoot image comes as a tarball with one file in it. A tarball
// is read apart here rather than unpacked: the header of the member says
// how long it is, and only its bytes are taken out of the archive.
//
// THE CHECK. The member's size must match what its header says, and the
// archive must hold it completely — a tarball that was cut short must not
// yield a half image.

/** The error a broken tarball raises. */
export class TarError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'TarError';
    }
}

/**
 * Reads one file of a tar archive.
 *
 * The name is matched exactly, and the bytes are checked against the size
 * the member's header holds.
 */
export function tarMember(archive: Uint8Array, member: string): Uint8Array {
    const decoder = new TextDecoder('utf-8');
    let offset = 0;

    while (offset + 512 <= archive.length) {
        const header = archive.subarray(offset, offset + 512);
        // An all-zero header is the end of the archive.
        if (header.every((byte) => byte === 0)) break;

        const name = decoder.decode(header.subarray(0, 100)).replace(/\0.*$/, '');
        const sizeField = decoder.decode(header.subarray(124, 136)).replace(/\0.*$/, '').trim();
        const size = sizeField === '' ? 0 : Number.parseInt(sizeField, 8);
        if (!Number.isFinite(size) || size < 0) {
            throw new TarError(`the tar entry ${name} has no size`);
        }

        const dataStart = offset + 512;
        const dataEnd = dataStart + size;
        if (dataEnd > archive.length) {
            throw new TarError(`the tar entry ${name} arrived incomplete`);
        }

        if (name === member) {
            return archive.slice(dataStart, dataEnd);
        }

        // The next header starts at the next 512-byte boundary after the
        // member's data.
        offset = dataStart + Math.ceil(size / 512) * 512;
    }

    throw new TarError(`the archive has no entry ${member}`);
}
