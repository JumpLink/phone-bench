// The hardware-free tests of the root install.
//
// WHAT IS TESTED HERE. The VibeOS system zip is a real ZIP built by the test,
// ssh is a fake, and the console's partition is a local file the job writes
// into. Nothing reaches a console.
//
// The cases are the Python prototype's test_root_install.py.

import { describe, expect, it } from '@gjsify/unit';
import {
    closeSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
    writeSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { runProgram } from './program.js';
import { crc32 } from '@phone-bench/core';
import {
    DEBS_DIR,
    MOUNT,
    checkTarget,
    extras,
    finishRoot,
    imageSource,
    probe,
    readImage,
    runInstallJob,
    startInstall,
} from './switch/root-install.js';
import type { ImageWriter, Ssh, SshResult } from './switch/root-install.js';

/** Expects `build` to throw an error whose class name is `name` (the matcher takes only Error itself). */
function throwsNamed(build: () => unknown, name: string): void {
    let caught: unknown;
    try {
        build();
    } catch (error) {
        caught = error;
    }
    expect(caught instanceof Error ? caught.name : undefined).toBe(name);
}

const IMAGE = Uint8Array.from([
    ...Array.from({ length: 256 * 40 }, (_, index) => index % 256),
    0x74,
    0x61,
    0x69,
    0x6c,
]);
const PROBE_OK = new TextEncoder().encode(
    'block=1\nsectors=200\nemmc=0\nmounted=0\nlabel=vibeos\ntype=ext4\n',
);

const encoder = new TextEncoder();

/** A stored-entry ZIP, so the bench's own reader is what reads it. */
function makeZip(entries: [string, Uint8Array][]): Uint8Array {
    const locals: Uint8Array[] = [];
    const centrals: Uint8Array[] = [];
    let offset = 0;
    for (const [name, data] of entries) {
        const nameBytes = encoder.encode(name);
        const crc = crc32(data);
        const local = new Uint8Array(30 + nameBytes.length + data.length);
        const localView = new DataView(local.buffer);
        localView.setUint32(0, 0x04034b50, true);
        localView.setUint16(4, 20, true);
        localView.setUint32(14, crc, true);
        localView.setUint32(18, data.length, true);
        localView.setUint32(22, data.length, true);
        localView.setUint16(26, nameBytes.length, true);
        local.set(nameBytes, 30);
        local.set(data, 30 + nameBytes.length);
        locals.push(local);

        const central = new Uint8Array(46 + nameBytes.length);
        const centralView = new DataView(central.buffer);
        centralView.setUint32(0, 0x02014b50, true);
        centralView.setUint16(4, 20, true);
        centralView.setUint16(6, 20, true);
        centralView.setUint32(16, crc, true);
        centralView.setUint32(20, data.length, true);
        centralView.setUint32(24, data.length, true);
        centralView.setUint16(28, nameBytes.length, true);
        centralView.setUint32(42, offset, true);
        central.set(nameBytes, 46);
        centrals.push(central);
        offset += local.length;
    }
    const directory = centrals.reduce((sum, entry) => sum + entry.length, 0);
    const end = new Uint8Array(22);
    const endView = new DataView(end.buffer);
    endView.setUint32(0, 0x06054b50, true);
    endView.setUint16(8, entries.length, true);
    endView.setUint16(10, entries.length, true);
    endView.setUint32(12, directory, true);
    endView.setUint32(16, offset, true);
    return concat([...locals, ...centrals, end]);
}

function concat(parts: Uint8Array[]): Uint8Array {
    const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const part of parts) {
        joined.set(part, offset);
        offset += part.length;
    }
    return joined;
}

async function collect(source: Parameters<typeof readImage>[0]): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    for await (const part of readImage(source)) parts.push(part);
    return concat(parts);
}

function digest(data: Uint8Array): string {
    return createHash('sha256').update(data).digest('hex');
}

/** Writes a VibeOS system zip: rootfs.img.N parts plus vibeos-sums.txt. */
function systemZip(path: string, data: Uint8Array, chunk: number, sums?: string): void {
    const parts: Uint8Array[] = [];
    for (let offset = 0; offset < data.length; offset += chunk)
        parts.push(data.slice(offset, offset + chunk));
    const entries: [string, Uint8Array][] = parts.map((part, index) => [`rootfs.img.${index}`, part]);
    const text = sums ?? `rootfs ${data.length} ${digest(data)}\nchunks ${parts.length} ${chunk}\n`;
    entries.push(['vibeos-sums.txt', encoder.encode(text)]);
    writeFileSync(path, makeZip(entries));
}

/** The console's answers; it records every command and the stdin it got. */
class FakeSsh {
    readonly calls: { command: string; data?: Uint8Array }[] = [];
    readonly stdout: Uint8Array;
    readonly returncode: number;

    constructor(stdout: Uint8Array = PROBE_OK, returncode = 0) {
        this.stdout = stdout;
        this.returncode = returncode;
    }

    readonly call: Ssh = (command, options = {}) => {
        this.calls.push({ command, data: options.data });
        return {
            status: this.returncode,
            stdout: this.stdout,
            stderr: encoder.encode('refused'),
        } satisfies SshResult;
    };
}

export default async () => {
    await describe('the image source', async () => {
        await it('joins a system zip back to the summed image', async () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-root-'));
            try {
                const path = join(root, 'system.zip');
                systemZip(path, IMAGE, 4096);
                const source = await imageSource(path);
                expect(source.parts).toStrictEqual(['rootfs.img.0', 'rootfs.img.1', 'rootfs.img.2']);
                expect(source.size).toBe(IMAGE.length);
                expect(await collect(source)).toStrictEqual(IMAGE);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it('refuses a zip without sums', async () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-root-'));
            try {
                const path = join(root, 'other.zip');
                writeFileSync(path, makeZip([['rootfs.img.0', IMAGE]]));
                await expect(imageSource(path)).rejects.toThrow(/vibeos-sums.txt/);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it('refuses a zip that lacks a part', async () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-root-'));
            try {
                const path = join(root, 'short.zip');
                systemZip(path, IMAGE, 4096, `rootfs ${IMAGE.length} x\nchunks 4 4096\n`);
                await expect(imageSource(path)).rejects.toThrow(/rootfs.img.3/);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it('gives a plain image no expected hash', async () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-root-'));
            try {
                const path = join(root, 'rootfs.img');
                writeFileSync(path, IMAGE);
                const source = await imageSource(path);
                expect([source.kind, source.size, source.sha256]).toStrictEqual([
                    'image',
                    IMAGE.length,
                    undefined,
                ]);
                expect(await collect(source)).toStrictEqual(IMAGE);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });
    });

    await describe('the target', async () => {
        await it('reads the console answer', () => {
            const fake = new FakeSsh();
            const target = probe('/dev/mmcblk0p2', fake.call);
            expect(target.bytes).toBe(200 * 512);
            expect([target.number, target.label, target.emmc]).toStrictEqual([2, 'vibeos', false]);
            expect(fake.calls[0]?.command.includes('/dev/mmcblk0p2 mmcblk0')).toBe(true);
        });

        await it('refuses anything but an mmc partition', () => {
            for (const name of ['/dev/mmcblk0', '/dev/sda2', '/dev/mmcblk0p2;reboot']) {
                throwsNamed(() => probe(name, new FakeSsh().call), 'SdError');
            }
        });

        await it('reports a silent console', () => {
            expect(() => probe('/dev/mmcblk0p2', new FakeSsh(new Uint8Array(), 255).call)).toThrow(/SSH/);
        });

        await it('guards the partition', () => {
            const good = probe('/dev/mmcblk0p2', new FakeSsh().call);
            checkTarget(good, 100);
            const cases: [string, Record<string, unknown>][] = [
                ['does not exist', { block: false }],
                ['eMMC', { emmc: true }],
                ['first partition', { number: 1 }],
                ['mounted', { mounted: true }],
                ['label', { label: 'SWITCH SD' }],
                ['holds', { bytes: 50 }],
            ];
            for (const [message, change] of cases) {
                expect(() => checkTarget({ ...good, ...change }, 100)).toThrow(new RegExp(message));
            }
        });
    });

    await describe('the install job', async () => {
        function setup(): { root: string; partition: string; job: (image: string) => string } {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-install-'));
            const partition = join(root, 'partition');
            writeFileSync(partition, new Uint8Array(IMAGE.length + 4096));
            const job = (image: string): string => {
                const directory = join(root, 'jobs/1-install');
                mkdirSync(directory, { recursive: true });
                writeFileSync(
                    join(directory, 'spec.json'),
                    JSON.stringify({
                        dest: partition,
                        image: {
                            kind: 'image',
                            path: image,
                            size: statSync(image).size,
                            parts: [basename(image)],
                        },
                        payload: null,
                        debs: [],
                    }),
                );
                return directory;
            };
            return { root, partition, job };
        }

        const localRun: Ssh = (command) => {
            const result = runProgram(['sh', '-c', command]);
            return {
                status: result.status,
                stdout: encoder.encode(result.stdout),
                stderr: encoder.encode(result.stderr),
            };
        };

        const localSpawn = (partition: string): ImageWriter => {
            const fd = openSync(partition, 'r+');
            let offset = 0;
            return {
                write(data: Uint8Array): void {
                    writeSync(fd, data, 0, data.length, offset);
                    offset += data.length;
                },
                close(): void {},
                result(): { status: number; stderr: string } {
                    closeSync(fd);
                    return { status: 0, stderr: '' };
                },
            };
        };

        await it('writes the image and verifies the read-back', async () => {
            const s = setup();
            try {
                const image = join(s.root, 'rootfs.img');
                writeFileSync(image, IMAGE);
                const directory = s.job(image);
                expect(
                    await runInstallJob(directory, {
                        run: localRun,
                        spawn: localSpawn,
                        say: () => undefined,
                    }),
                ).toBe(0);
                const status = JSON.parse(readFileSync(join(directory, 'status.json'), 'utf8')) as Record<
                    string,
                    unknown
                >;
                expect([status.state, status.verified]).toStrictEqual(['done', true]);
                expect(new Uint8Array(readFileSync(s.partition)).subarray(0, IMAGE.length)).toStrictEqual(
                    IMAGE,
                );
            } finally {
                rmSync(s.root, { recursive: true, force: true });
            }
        });

        await it('fails an image that does not match its sums', async () => {
            const s = setup();
            try {
                const image = join(s.root, 'system.zip');
                systemZip(image, IMAGE, 4096, `rootfs ${IMAGE.length} ${'0'.repeat(64)}\nchunks 3 4096\n`);
                const directory = join(s.root, 'jobs/1-install');
                mkdirSync(directory, { recursive: true });
                writeFileSync(
                    join(directory, 'spec.json'),
                    JSON.stringify({
                        dest: s.partition,
                        image: await imageSource(image),
                        payload: null,
                        debs: [],
                    }),
                );
                expect(
                    await runInstallJob(directory, {
                        run: localRun,
                        spawn: localSpawn,
                        say: () => undefined,
                    }),
                ).toBe(1);
                const status = JSON.parse(readFileSync(join(directory, 'status.json'), 'utf8')) as Record<
                    string,
                    unknown
                >;
                expect(String(status.error)).toContain('does not match its sums');
            } finally {
                rmSync(s.root, { recursive: true, force: true });
            }
        });
    });

    await describe('the extras', async () => {
        await it('unpacks the payload and the debs into the mounted root', () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-extras-'));
            try {
                writeFileSync(join(root, 'payload.tar'), 'tar');
                mkdirSync(join(root, 'debs'));
                writeFileSync(join(root, 'debs/a_1_arm64.deb'), 'deb');
                const spec = {
                    dest: '/dev/mmcblk0p2',
                    ...extras(join(root, 'payload.tar'), join(root, 'debs')),
                };
                // The fake console answers sha256sum with a digest that matches the deb.
                const digest = sha256('deb');
                const fake = new FakeSsh(encoder.encode(`${digest}  x\n`));
                const done = finishRoot(spec, fake.call);
                const commands = fake.calls.map((entry) => entry.command);
                expect(commands[0]?.startsWith(`mkdir -p ${MOUNT} && mount -o rw /dev/mmcblk0p2 `)).toBe(
                    true,
                );
                expect(
                    fake.calls.some(
                        (entry) => entry.command === `tar -C ${MOUNT} -xf -` && entry.data !== undefined,
                    ),
                ).toBe(true);
                expect(commands.at(-1)?.endsWith(`umount ${MOUNT}`)).toBe(true);
                expect(done).toStrictEqual(['payload payload.tar', `1 debs in ${DEBS_DIR}`]);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it('refuses an empty debs directory', () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-extras-'));
            try {
                expect(() => extras(undefined, root)).toThrow(/no .deb/);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        await it('starts nothing on a dry run', async () => {
            const root = mkdtempSync(join(tmpdir(), 'phone-bench-dry-'));
            try {
                const image = join(root, 'rootfs.img');
                writeFileSync(image, IMAGE);
                const plan = await startInstall(image, '/dev/mmcblk0p2', {
                    dryRun: true,
                    run: new FakeSsh().call,
                    root: join(root, 'jobs'),
                });
                expect(plan.dry_run).toBe(true);
                expect(() => statSync(join(root, 'jobs'))).toThrow();
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });
    });
};

/** The SHA-256 a fake sha256sum answers with: node's own hash. */
function sha256(text: string): string {
    return createHash('sha256').update(text).digest('hex');
}
