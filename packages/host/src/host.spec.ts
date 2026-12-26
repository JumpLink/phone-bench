// The tests of the host's own logic: the archive readers, the C array
// reader, the library paths and the device lookup.
//
// WHAT IS TESTED HERE. The parts that are pure enough to check without a
// device and without the network: the ZIP reader against an archive the
// test builds itself, the tar reader against a tarball the test builds
// itself, the C array reader against a source the test writes, and the
// device lookup against a mock namespace.
//
// WHAT IS NOT. The network. The fetch is the seam where the network is,
// and it is checked against the files it produced on the real machine —
// not in a test that would have to reach out to the internet.

import { describe, expect, it } from '@gjsify/unit';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, gzipSync } from 'node:zlib';

import { ArchiveError, crc32, zipMember } from './zip.js';
import { TarError, tarMember } from './tar.js';
import { GzipError, gzippedTarMember } from './gzip.js';
import { parseCArray } from './sources.js';
import { libraryRoot, payloadPaths, payloadTarget } from './library.js';
import { findAppleDevice, findOibConsole } from './usb.js';
import type { UsbNamespace } from './usb.js';
import { candidatePaths, existingPath, PayloadError, readPinned } from './files.js';
import { hasAllPrograms } from './syringe.js';
import { CHAIN_PAYLOADS } from '@phone-bench/core';
import type { Pin } from '@phone-bench/core';

export default async () => {
    await describe('the ZIP reader', async () => {
        await it('reads a member out of an archive', async () => {
            const archive = buildZip({ 'Firmware/dfu/iBSS.n90ap.RELEASE.dfu': 'the iBSS' });
            const member = await zipMember(
                async (start, end) => archive.slice(start, end + 1),
                archive.length,
                'Firmware/dfu/iBSS.n90ap.RELEASE.dfu',
            );
            expect(new TextDecoder().decode(member)).toEqual('the iBSS');
        });

        await it('reads a member that was compressed', async () => {
            // A long, compressible member: the archive stores it deflated.
            const text = 'A'.repeat(4096);
            const archive = buildZip({ 'big.txt': text }, { deflate: true });
            const member = await zipMember(
                async (start, end) => archive.slice(start, end + 1),
                archive.length,
                'big.txt',
            );
            expect(new TextDecoder().decode(member)).toEqual(text);
        });

        await it('stops at the size the archive names, and at the largest the caller takes', async () => {
            const said = async (archive: Uint8Array, largest?: number): Promise<string> => {
                try {
                    const read = async (start: number, end: number) => archive.slice(start, end + 1);
                    await zipMember(read, archive.length, 'a', largest);
                    return '';
                } catch (error) {
                    return error instanceof ArchiveError ? error.message : 'another error';
                }
            };
            const archive = buildZip({ a: 'A'.repeat(100_000) }, { deflate: true });
            expect(await said(archive, 100_000)).toBe('');
            expect(await said(archive, 99_999)).toContain('larger than 99999 bytes');
            // The directory entry lies before its name and the 22 bytes at the end.
            new DataView(archive.buffer).setUint32(archive.length - 22 - 47 + 24, 10, true);
            expect(await said(archive)).toContain('larger than the archive says');
        });

        await it('refuses an archive that holds no such member', async () => {
            const archive = buildZip({ 'other.txt': 'x' });
            let refused = false;
            try {
                await zipMember(
                    async (start, end) => archive.slice(start, end + 1),
                    archive.length,
                    'missing.txt',
                );
            } catch (error) {
                refused = error instanceof ArchiveError;
            }
            expect(refused).toEqual(true);
        });

        await it('refuses an archive that is too small to be one', async () => {
            let refused = false;
            try {
                await zipMember(async () => new Uint8Array(4), 4, 'x');
            } catch (error) {
                refused = error instanceof ArchiveError;
            }
            expect(refused).toEqual(true);
        });

        await it('computes the CRC-32 of bytes', async () => {
            // The CRC-32 of "123456789" is a known number.
            expect(crc32(new TextEncoder().encode('123456789'))).toEqual(0xcbf43926);
        });
    });

    await describe('the tar reader', async () => {
        await it('reads a file out of a tarball', async () => {
            const archive = buildTar({ 'iphone_4_openiboot.bin': 'the image' });
            const member = tarMember(archive, 'iphone_4_openiboot.bin');
            expect(new TextDecoder().decode(member)).toEqual('the image');
        });

        await it('refuses a tarball that holds no such file', async () => {
            const archive = buildTar({ 'other.bin': 'x' });
            let refused = false;
            try {
                tarMember(archive, 'missing.bin');
            } catch (error) {
                refused = error instanceof TarError;
            }
            expect(refused).toEqual(true);
        });

        await it('refuses a tarball that was cut short', async () => {
            const archive = buildTar({ 'big.bin': 'A'.repeat(2048) });
            let refused = false;
            try {
                tarMember(archive.slice(0, 1024), 'big.bin');
            } catch (error) {
                refused = error instanceof TarError;
            }
            expect(refused).toEqual(true);
        });
    });

    await describe('the gzip reader', async () => {
        await it('reads a file out of a gzipped tarball', async () => {
            const archive = gzipSync(buildTar({ 'iphone_4_openiboot.bin': 'the image' }));
            const member = gzippedTarMember(new Uint8Array(archive), 'iphone_4_openiboot.bin');
            expect(new TextDecoder().decode(member)).toEqual('the image');
        });

        await it('refuses an archive that is not gzip', async () => {
            let refused = false;
            try {
                gzippedTarMember(new Uint8Array([1, 2, 3, 4]), 'x.bin');
            } catch (error) {
                refused = error instanceof GzipError;
            }
            expect(refused).toEqual(true);
        });

        await it('refuses a gzipped tarball that holds no such file', async () => {
            const archive = gzipSync(buildTar({ 'other.bin': 'x' }));
            let refused = false;
            try {
                gzippedTarMember(new Uint8Array(archive), 'missing.bin');
            } catch (error) {
                refused = error instanceof TarError;
            }
            expect(refused).toEqual(true);
        });
    });

    await describe('the C array reader', async () => {
        await it('reads the bytes of a C array', async () => {
            const source = 'const unsigned char iBSS_n90ap[] = {\n  0x0e, 0x0b, 0x00,\n};\n';
            const bytes = parseCArray(source);
            expect(Array.from(bytes)).toEqualArray([0x0e, 0x0b, 0x00]);
        });

        await it('refuses a source that holds no array', async () => {
            let refused = false;
            try {
                parseCArray('nothing here');
            } catch {
                refused = true;
            }
            expect(refused).toEqual(true);
        });
    });

    await describe('the library paths', async () => {
        await it('lives in the XDG data directory', async () => {
            expect(libraryRoot('/data', '/home/someone')).toEqual('/data/phone-bench/apple');
        });

        await it('falls back to the home directory', async () => {
            expect(libraryRoot(undefined, '/home/someone')).toEqual(
                '/home/someone/.local/share/phone-bench/apple',
            );
        });

        await it('names the directory after the hash', async () => {
            const pin: Pin = {
                fileName: 'ibss.bin',
                bytes: 104192,
                sha256: 'a8e1fe0039a72668a301160837a0e8d703544f454a0a11736a6ed9386fca5f9f',
            };
            expect(payloadTarget('/root', 'payloads/syringe', pin)).toEqual(
                '/root/payloads/syringe/a8e1fe0039a72668/ibss.bin',
            );
        });

        await it('offers the layout without the hash directory too', async () => {
            const pin: Pin = {
                fileName: 'ibss.bin',
                bytes: 1,
                sha256: 'a8e1fe0039a72668a301160837a0e8d703544f454a0a11736a6ed9386fca5f9f',
            };
            const paths = payloadPaths('/root', 'payloads/syringe', pin);
            expect(paths.length).toEqual(2);
            expect(paths[1]).toEqual('/root/payloads/syringe/ibss.bin');
        });

        await it('offers the same paths for the file helper', async () => {
            const pin: Pin = {
                fileName: 'ibss.bin',
                bytes: 1,
                sha256: 'a8e1fe0039a72668a301160837a0e8d703544f454a0a11736a6ed9386fca5f9f',
            };
            expect(candidatePaths('/root', 'payloads/syringe', pin)).toEqualArray(
                payloadPaths('/root', 'payloads/syringe', pin),
            );
        });

        await it('reports no path for a payload that is not there', async () => {
            expect(existingPath(['/nowhere/at/all'])).toEqual(undefined);
        });
    });

    await describe('the payloads of the chain', async () => {
        // THE TEST THAT WOULD HAVE CAUGHT THE 368-VERSUS-576 CASE.
        //
        // The fetch put ipwndfu's 368-byte shellcode where the chain
        // wanted syringe's 576-byte payload, and the run only died at the
        // device. Here the bytes are checked against the pin of the ROLE
        // that asks for them: a file of the wrong size under the right
        // name is refused, whatever the name says.

        await it('reads the payload of a role only if it matches the pin', async () => {
            const dir = mkdtempSync(join(tmpdir(), 'phone-bench-spec-'));
            try {
                const role = CHAIN_PAYLOADS.limera1n;
                const path = join(dir, role.pin.fileName);
                // The right name, the wrong bytes: ipwndfu's shellcode
                // under syringe's payload name.
                writeFileSync(path, new Uint8Array(368).fill(0x11));
                let refused = false;
                try {
                    readPinned(path, role.pin, "syringe's limera1n payload");
                } catch (error) {
                    refused = error instanceof PayloadError;
                }
                expect(refused).toEqual(true);
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        });

        await it('reads the payload of a role when the bytes match', async () => {
            const dir = mkdtempSync(join(tmpdir(), 'phone-bench-spec-'));
            try {
                const role = CHAIN_PAYLOADS.ipwndfu;
                const path = join(dir, role.pin.fileName);
                // The right name and the right size, but not the right
                // hash: refused as well.
                writeFileSync(path, new Uint8Array(role.pin.bytes).fill(0x11));
                let refused = false;
                try {
                    readPinned(path, role.pin, "ipwndfu's limera1n shellcode");
                } catch (error) {
                    refused = error instanceof PayloadError;
                }
                expect(refused).toEqual(true);
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        });

        await it('keeps every role of the chain in its own directory', async () => {
            const roles = Object.keys(CHAIN_PAYLOADS) as (keyof typeof CHAIN_PAYLOADS)[];
            for (const role of roles) {
                const entry = CHAIN_PAYLOADS[role];
                const paths = payloadPaths('/root', entry.kind, entry.pin);
                // The hash-named directory is the one the bench writes to.
                expect(paths[0]).toEqual(
                    `/root/${entry.kind}/${entry.pin.sha256.slice(0, 16)}/${entry.pin.fileName}`,
                );
            }
        });

        await it('does not let the two limera1n files share a path', async () => {
            const syringe = payloadPaths('/root', CHAIN_PAYLOADS.limera1n.kind, CHAIN_PAYLOADS.limera1n.pin);
            const ipwndfu = payloadPaths('/root', CHAIN_PAYLOADS.ipwndfu.kind, CHAIN_PAYLOADS.ipwndfu.pin);
            expect(syringe[0] === ipwndfu[0]).toEqual(false);
            expect(syringe[0]).toContain('9a2774ff8e1a5110');
            expect(ipwndfu[0]).toContain('59f585a45112b6e2');
        });

        // WHY THIS TEST. The toolchain check once read the child's STDERR
        // instead of its STDOUT, so it reported a missing assembler on a
        // machine that had one, and the fetch refused to build syringe's
        // payload. The check must look at the stream the answer is on.
        await it('finds the ARM assembler on the PATH', async () => {
            // The bench machine carries the toolchain, so the check has to
            // find it. It must not say so for the wrong reason, and it
            // must not throw.
            expect(hasAllPrograms(['arm-none-eabi-as'])).toEqual(true);
        });

        await it('does not mistake a missing program for a present one', async () => {
            // A program that does not exist is not found. The check must
            // not report it as present, because that would let the build
            // fail later with a worse message.
            expect(hasAllPrograms(['arm-none-eabi-does-not-exist'])).toEqual(false);
        });
    });

    await describe('the device lookup', async () => {
        const dfuSerial =
            'CPID:8930 CPRV:20 CPFM:03 SCEP:03 BDID:00 ECID:00A2F90E40D2E2CE IBFL:3C SRTG:[iBoot-574.4]';

        await it('finds the DFU device with a given ECID', async () => {
            const usb = mockUsb([{ vendorId: 0x05ac, productId: 0x1227, serialNumber: dfuSerial }]);
            const found = await findAppleDevice(usb, '00a2f90e40d2e2ce');
            expect(found?.serialNumber).toEqual(dfuSerial);
        });

        await it('does not take a device with a different ECID', async () => {
            const usb = mockUsb([{ vendorId: 0x05ac, productId: 0x1227, serialNumber: dfuSerial }]);
            expect(await findAppleDevice(usb, '0000000000000000')).toEqual(undefined);
        });

        await it('does not take the openiBoot console for the DFU lookup', async () => {
            const usb = mockUsb([{ vendorId: 0x0525, productId: 0x1280, serialNumber: 'console' }]);
            expect(await findAppleDevice(usb, '')).toEqual(undefined);
        });

        await it('finds the console on its own', async () => {
            const usb = mockUsb([{ vendorId: 0x0525, productId: 0x1280, serialNumber: 'console' }]);
            expect((await findOibConsole(usb))?.productId).toEqual(0x1280);
        });

        await it('takes the recovery mode device too', async () => {
            const usb = mockUsb([{ vendorId: 0x05ac, productId: 0x1281, serialNumber: dfuSerial }]);
            expect(await findAppleDevice(usb, '')).toBeDefined();
        });
    });
};

/** A mock USB namespace with the devices it was given. */
function mockUsb(
    devices: readonly { vendorId: number; productId: number; serialNumber: string }[],
): UsbNamespace {
    return {
        async getDevices() {
            return devices as never;
        },
    };
}

/**
 * Builds a ZIP archive with the members it was given.
 *
 * It is a small but real archive: the local headers, the central directory
 * and the end-of-central-directory record, with the CRC-32s the reader
 * checks.
 */
function buildZip(
    members: Readonly<Record<string, string>>,
    options: { readonly deflate?: boolean } = {},
): Uint8Array {
    const encoder = new TextEncoder();
    const chunks: Uint8Array[] = [];
    const directory: Uint8Array[] = [];
    let offset = 0;

    for (const [name, text] of Object.entries(members)) {
        const raw = encoder.encode(text);
        const packed = options.deflate === true ? new Uint8Array(deflateRawSync(raw)) : raw;
        const method = options.deflate === true ? 8 : 0;
        const nameBytes = encoder.encode(name);
        const crc = crc32(raw);

        const local = new Uint8Array(30 + nameBytes.length);
        const localView = new DataView(local.buffer);
        localView.setUint32(0, 0x04034b50, true);
        localView.setUint16(4, 20, true);
        localView.setUint16(6, 0, true);
        localView.setUint16(8, method, true);
        localView.setUint32(14, crc, true);
        localView.setUint32(18, packed.length, true);
        localView.setUint32(22, raw.length, true);
        localView.setUint16(26, nameBytes.length, true);
        local.set(nameBytes, 30);
        chunks.push(local, packed);

        const entry = new Uint8Array(46 + nameBytes.length);
        const entryView = new DataView(entry.buffer);
        entryView.setUint32(0, 0x02014b50, true);
        entryView.setUint16(10, method, true);
        entryView.setUint32(16, crc, true);
        entryView.setUint32(20, packed.length, true);
        entryView.setUint32(24, raw.length, true);
        entryView.setUint16(28, nameBytes.length, true);
        entryView.setUint32(42, offset, true);
        entry.set(nameBytes, 46);
        directory.push(entry);

        offset += local.length + packed.length;
    }

    const directoryBytes = concat(directory);
    const eocd = new Uint8Array(22);
    const eocdView = new DataView(eocd.buffer);
    eocdView.setUint32(0, 0x06054b50, true);
    eocdView.setUint16(8, Object.keys(members).length, true);
    eocdView.setUint16(10, Object.keys(members).length, true);
    eocdView.setUint32(12, directoryBytes.length, true);
    eocdView.setUint32(16, offset, true);

    return concat([...chunks, directoryBytes, eocd]);
}

/** Builds a tar archive with the files it was given. */
function buildTar(members: Readonly<Record<string, string>>): Uint8Array {
    const encoder = new TextEncoder();
    const chunks: Uint8Array[] = [];

    for (const [name, text] of Object.entries(members)) {
        const data = encoder.encode(text);
        const header = new Uint8Array(512);
        header.set(encoder.encode(name).subarray(0, 100), 0);
        const size = data.length.toString(8).padStart(11, '0');
        header.set(encoder.encode(size).subarray(0, 11), 124);
        header.set(encoder.encode('00000000000').subarray(0, 11), 136);
        // The checksum is the sum of the header's bytes with the checksum
        // field itself read as spaces.
        header.fill(0x20, 148, 156);
        let sum = 0;
        for (const byte of header) sum += byte;
        header.set(encoder.encode(sum.toString(8).padStart(6, '0') + '\0 ').subarray(0, 8), 148);
        chunks.push(header, data);
        const padding = (512 - (data.length % 512)) % 512;
        if (padding > 0) chunks.push(new Uint8Array(padding));
    }

    chunks.push(new Uint8Array(1024));
    return concat(chunks);
}

/** Joins the byte arrays into one. */
function concat(chunks: readonly Uint8Array[]): Uint8Array {
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const result = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
        result.set(chunk, at);
        at += chunk.length;
    }
    return result;
}
