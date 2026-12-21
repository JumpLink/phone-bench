// The library write: the port of test_apple.py's ShellcodeLibraryTests
// staging check. The download itself is a network seam; what is tested here
// is that a payload is checked before it is moved into place.

import { describe, expect, it } from '@gjsify/unit';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { sha256Hex } from '@phone-bench/core';

import { PayloadError, readPinned, writePinned } from './files.js';

const DATA = new TextEncoder().encode('APPLE');
const PIN = { fileName: 'iBSS.n90ap.RELEASE.dfu', bytes: DATA.length, sha256: sha256Hex(DATA) };

export default async () => {
    await describe('the library write', async () => {
        await it('stages, verifies and moves the payload', () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-fetch-'));
            try {
                const target = join(root, 'images', PIN.sha256.slice(0, 16), PIN.fileName);
                writePinned(target, DATA, PIN, "Apple's iBSS DFU image");
                expect(existsSync(target)).toEqual(true);
                expect(existsSync(`${target}.part`)).toEqual(false);
                expect(readPinned(target, PIN, "Apple's iBSS DFU image")).toStrictEqual(DATA);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it('never puts a wrong download in place', () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-fetch-'));
            try {
                const target = join(root, 'images', PIN.sha256.slice(0, 16), PIN.fileName);
                let raised: unknown;
                try {
                    writePinned(target, new Uint8Array(DATA.length), PIN, "Apple's iBSS DFU image");
                } catch (error) {
                    raised = error;
                }
                expect(raised instanceof PayloadError).toEqual(true);
                expect(existsSync(target)).toEqual(false);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });
    });
};
