// The Linux bring-up shell on the iPhone and what runs over it.
//
// After the boot chain the phone runs a Linux initramfs that serves a root
// shell on TCP, reachable over the USB Ethernet gadget. Everything here is
// the host side of that shell: no USB access and no lease, only the host
// side of the interface has to be up.
//
// The socket is asynchronous on purpose. The kexec and tools flows serve the
// kernel over HTTP while the phone downloads it, so the main loop must stay
// free between the shell's reads.

import { createServer } from 'node:http';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import GLib from 'gi://GLib';

import {
    AppleDfuError,
    LINUX_SCANOUT_QUERY,
    LINUX_SHELL_MAX_OUTPUT,
    LINUX_SHELL_PORT,
    UsageError,
    _,
    bgrxRows,
    bootIdentity,
    fmt,
    linuxKeyCommand,
    parseFramebufferGeometry,
    parseShellSession,
    screenshotPlan,
    sha256Hex,
} from '@phone-bench/core';
import type { ScreenshotSource } from '@phone-bench/core';

import { encodePng } from './png.js';

/** The default phone address over the USB Ethernet gadget. */
export const LINUX_HOST = '10.0.0.2';

/** The host address the phone fetches served files from. */
export const SERVE_ADDRESS = '10.0.0.1';

/** The tools the bring-up initramfs is deployed with. */
export const LINUX_TOOLS = ['i2c-probe', 'spi-probe', 'atoll-term', 'n90-touch', 'touch-fw.bin'];

/** The kexec loader in the phone's initramfs. */
export const LINUX_KEXEC_LOADER = '/sbin/kexec-boot';

/** The files the kexec loader takes. */
export const LINUX_KEXEC_FILES = ['zImage', 'dtb'] as const;

/** The device-tree magic. */
export const FDT_MAGIC = new Uint8Array([0xd0, 0x0d, 0xfe, 0xed]);

/** One answer of the phone's shell. */
export interface ShellRecord {
    readonly host: string;
    readonly port: number;
    readonly command: string;
    readonly output: string;
    readonly status: number | null;
}

/** What a shell command can be run with. */
export interface ShellOptions {
    readonly host?: string;
    readonly port?: number;
    readonly timeout?: number;
}

/** The part of a TCP socket the shell needs. */
export interface ShellSocket {
    write(data: Uint8Array): boolean | void;
    on(event: 'connect', listener: () => void): unknown;
    on(event: 'data', listener: (data: Uint8Array) => void): unknown;
    on(event: 'error', listener: (error: Error) => void): unknown;
    on(event: 'close' | 'end', listener: () => void): unknown;
    destroy?(): void;
    end?(): void;
}

/** How a shell socket is opened; a seam for the tests. */
export type Connect = (options: { host: string; port: number; timeout: number }) => ShellSocket;

/** The default connection: node:net against the phone's address. */
export const defaultConnect: Connect = ({ host, port, timeout }) => {
    const socket = createConnection({ host, port });
    socket.setTimeout(timeout * 1000);
    return socket as unknown as ShellSocket;
};

/**
 * Runs one command in the bring-up shell and returns its output.
 *
 * The shell has no prompt protocol, so the command is wrapped in two random
 * markers and the text between the last pair is the output; the exit status
 * follows the closing marker.
 */
export async function linuxShell(
    command: string,
    options: ShellOptions & { readonly connect?: Connect } = {},
): Promise<ShellRecord> {
    const host = options.host ?? LINUX_HOST;
    const port = options.port ?? LINUX_SHELL_PORT;
    const timeout = options.timeout ?? 10;
    const nonce = GLib.random_int().toString(16).padStart(8, '0');
    const begin = `__phone_bench_begin_${nonce}__`;
    const end = `__phone_bench_end_${nonce}__`;
    const line = `echo ${begin}; ${command}; echo ${end}$?\n`;

    const connect = options.connect ?? defaultConnect;
    const chunks: Uint8Array[] = [];
    let size = 0;
    let socket: ShellSocket;
    try {
        socket = connect({ host, port, timeout });
        await new Promise<void>((resolve, reject) => {
            let finished = false;
            let sent = false;
            const finish = (error?: Error): void => {
                if (finished) return;
                finished = true;
                socket.destroy?.();
                if (error !== undefined) reject(error);
                else resolve();
            };
            const onClose = (): void => {
                // A close before the line went out never reached the phone;
                // an empty answer would read as success.
                finish(sent ? undefined : new Error('closed before the connection stood'));
            };
            socket.on('data', (chunk) => {
                chunks.push(chunk);
                size += chunk.length;
                const text = new TextDecoder().decode(concat(chunks));
                if (text.includes(end)) finish();
                else if (size > LINUX_SHELL_MAX_OUTPUT) {
                    finish(
                        new AppleDfuError(
                            fmt(_('the shell output exceeded {bytes} bytes'), {
                                bytes: LINUX_SHELL_MAX_OUTPUT,
                            }),
                        ),
                    );
                }
            });
            socket.on('error', (error) => finish(error));
            socket.on('close', onClose);
            socket.on('end', () => finish());
            // gjsify drops a write made before the connection stands; node:net
            // buffers it. The line goes out only once 'connect' came.
            // Workaround; fixed upstream in gjsify: net.Socket._write buffers
            // while connecting instead of failing (packages/node/net/src/socket.ts)
            // — drop this once that has landed.
            socket.on('connect', () => {
                sent = true;
                socket.write(new TextEncoder().encode(line));
            });
        });
    } catch (error) {
        if (error instanceof AppleDfuError) throw error;
        throw new AppleDfuError(
            fmt(_('cannot reach the Linux shell at {host}:{port}: {error}'), {
                host,
                port,
                error: (error as { message?: string }).message ?? String(error),
            }),
        );
    }

    const text = new TextDecoder('utf-8', { fatal: false }).decode(concat(chunks));
    const { output, status } = parseShellSession(text, begin, end);
    return { host, port, command, output, status };
}

/** Joins byte chunks. */
function concat(chunks: readonly Uint8Array[]): Uint8Array {
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const joined = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
        joined.set(chunk, at);
        at += chunk.length;
    }
    return joined;
}

/** A screenshot's answer. */
export interface ScreenshotRecord {
    readonly host: string;
    readonly width: number;
    readonly height: number;
    readonly source: 'fb' | 'scanout';
    readonly bytes: number;
    readonly path: string;
}

/** What a screenshot needs; the shell is a seam for the tests. */
export interface ScreenshotOptions extends ShellOptions {
    readonly output?: string;
    readonly source?: ScreenshotSource;
    readonly shell?: (command: string, options: ShellOptions) => Promise<ShellRecord>;
}

/**
 * Reads the phone's display over the shell and writes it as a PNG.
 *
 * `fb` reads /dev/fb0, `scanout` the buffer the display controller scans
 * out, `auto` the scanout buffer when a simple framebuffer driver and a
 * dump-capable i2c-probe are there, else fb0.
 */
export async function linuxScreenshot(options: ScreenshotOptions = {}): Promise<ScreenshotRecord> {
    const host = options.host ?? LINUX_HOST;
    const port = options.port ?? LINUX_SHELL_PORT;
    const timeout = options.timeout ?? 30;
    const source = options.source ?? 'auto';
    if (source !== 'auto' && source !== 'fb' && source !== 'scanout') {
        throw new UsageError(fmt(_('unknown screenshot source: {source}'), { source }));
    }
    const shell = options.shell ?? ((command, settings) => linuxShell(command, settings));
    const settings = { host, port, timeout };

    const info = await shell(
        `busybox cat /sys/class/graphics/fb0/virtual_size /sys/class/graphics/fb0/bits_per_pixel`,
        settings,
    );
    const { width, height, bitsPerPixel } = parseFramebufferGeometry(info.output);
    if (bitsPerPixel !== 32) {
        throw new AppleDfuError(
            fmt(_('the framebuffer has {bpp} bits per pixel; only 32 is supported'), { bpp: bitsPerPixel }),
        );
    }

    const scanout = source === 'fb' ? '' : (await shell(LINUX_SCANOUT_QUERY, settings)).output;
    const plan = screenshotPlan(source, width, height, scanout);
    const capture = await shell(plan.command, settings);

    let raw: Uint8Array;
    try {
        raw = new Uint8Array(gunzipSync(Buffer.from(capture.output, 'base64')));
    } catch (error) {
        throw new AppleDfuError(
            fmt(_('the framebuffer capture could not be decoded: {error}'), {
                error: (error as { message?: string }).message ?? String(error),
            }),
        );
    }
    const expected = width * height * 4;
    if (raw.length < expected) {
        throw new AppleDfuError(
            fmt(_('the framebuffer capture is short: {got} of {want} bytes'), {
                got: raw.length,
                want: expected,
            }),
        );
    }

    const png = encodePng(width, height, bgrxRows(raw, width, height));
    const target = options.output ?? 'phone-screen.png';
    writeFileSync(target, png);
    return { host, width, height, source: plan.used, bytes: png.length, path: target };
}

/** A key-press answer. */
export interface KeyRecord {
    readonly host: string;
    readonly device: string;
    readonly keys: readonly string[];
    readonly hold_ms: number;
}

/** What a key press needs; the shell is a seam for the tests. */
export interface KeyOptions extends ShellOptions {
    readonly holdMs?: number;
    readonly shell?: (command: string, options: ShellOptions) => Promise<ShellRecord>;
}

/** Presses the phone's buttons in order by injecting evdev events. */
export async function linuxKey(names: readonly string[], options: KeyOptions = {}): Promise<KeyRecord> {
    const host = options.host ?? LINUX_HOST;
    const port = options.port ?? LINUX_SHELL_PORT;
    const timeout = options.timeout ?? 30;
    const holdMs = options.holdMs ?? 100;
    const shell = options.shell ?? ((command, settings) => linuxShell(command, settings));
    const record = await shell(linuxKeyCommand(names, holdMs), { host, port, timeout });
    const device = record.output.trim().split('\n').at(-1) ?? '';
    if ((record.status !== 0 && record.status !== null) || !device.startsWith('/dev/input/event')) {
        throw new AppleDfuError(
            fmt(_('no {device} input device on the phone: {output}'), {
                device: 'gpio-keys',
                output: record.output.trim(),
            }),
        );
    }
    return { host, device, keys: names, hold_ms: holdMs };
}

/** Serves in-memory files over HTTP while `work` runs, and hands it the base URL. */
export type ServeFiles = <T>(
    files: Readonly<Record<string, Uint8Array>>,
    address: string,
    work: (base: string) => Promise<T>,
) => Promise<T>;

/**
 * Serves in-memory files over HTTP on an ephemeral port.
 *
 * The phone fetches them itself over the USB Ethernet gadget, so the server
 * has to answer while the shell command runs: the caller's work is async and
 * the main loop serves in between.
 */
export const withServeFiles: ServeFiles = async (files, address, work) => {
    const server = createServer((request, response) => {
        const name = (request.url ?? '/').replace(/^\//, '');
        const data = files[name];
        if (data === undefined) {
            response.statusCode = 404;
            response.end();
            return;
        }
        response.setHeader('Content-Length', String(data.length));
        response.end(data);
    });
    await new Promise<void>((resolve, reject) => {
        server.on('error', (error: Error) =>
            reject(
                new AppleDfuError(
                    fmt(_('cannot serve the kernel on {address}: {error}'), {
                        address,
                        error: error.message,
                    }),
                ),
            ),
        );
        server.listen(0, address, () => resolve());
    });
    try {
        const port = (server.address() as { port: number }).port;
        return await work(`http://${address}:${port}`);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
};

/** What a kexec run needs. */
export interface KexecOptions {
    readonly zimage: string;
    readonly dtb: string;
    readonly host?: string;
    readonly port?: number;
    readonly serveAddress?: string;
    readonly loadOnly?: boolean;
    readonly bootTimeout?: number;
    readonly shell?: (command: string, options: ShellOptions) => Promise<ShellRecord>;
    readonly serve?: ServeFiles;
    readonly sleep?: (seconds: number) => Promise<void> | void;
    readonly clock?: () => number;
}

/** A kexec run's record, before and after the boot. */
export interface KexecRecord {
    readonly host: string;
    readonly zimage_bytes: number;
    readonly dtb_bytes: number;
    readonly old_boot_id: string;
    readonly old_version: string;
    readonly loaded: boolean;
    readonly booted: boolean;
    readonly new_boot_id?: string;
    readonly new_version?: string;
    readonly seconds?: number;
}

/** The default sleep, on the GLib main loop. */
function sleepSeconds(seconds: number): Promise<void> {
    return new Promise((resolve) => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.round(seconds * 1000), () => {
            resolve();
            return false;
        });
    });
}

/**
 * Boots a new kernel on the phone from the running Linux via kexec.
 *
 * Uploads the zImage and DTB over HTTP, checks their SHA-256 on the phone,
 * loads them, jumps, and waits until the shell answers with a new boot id.
 */
export async function linuxKexec(options: KexecOptions): Promise<KexecRecord> {
    const host = options.host ?? LINUX_HOST;
    const port = options.port ?? LINUX_SHELL_PORT;
    const serveAddress = options.serveAddress ?? SERVE_ADDRESS;
    const bootTimeout = options.bootTimeout ?? 180;
    const shell = options.shell ?? ((command, settings) => linuxShell(command, settings));
    const serve = options.serve ?? withServeFiles;
    const sleep = options.sleep ?? sleepSeconds;
    const clock = options.clock ?? (() => Date.now() / 1000);

    const data: Record<string, Uint8Array> = {
        zImage: new Uint8Array(readFileSync(options.zimage)),
        dtb: new Uint8Array(readFileSync(options.dtb)),
    };
    const dtb = data.dtb as Uint8Array;
    if (!FDT_MAGIC.every((byte, index) => dtb[index] === byte)) {
        throw new AppleDfuError(fmt(_('{path} is not a device tree blob'), { path: options.dtb }));
    }

    const probe = await shell(
        'busybox cat /proc/sys/kernel/random/boot_id; busybox uname -v; ' +
            'test -e /sys/kernel/kexec_loaded && echo kexec=yes; ' +
            `test -x ${LINUX_KEXEC_LOADER} && echo loader=yes`,
        { host, port, timeout: 10 },
    );
    const [oldId, oldVersion] = bootIdentity(probe.output);
    if (!probe.output.includes('kexec=yes') || !probe.output.includes('loader=yes')) {
        throw new AppleDfuError(
            fmt(
                _(
                    'the running kernel cannot kexec (no CONFIG_KEXEC or no {loader}); ' +
                        'boot a kexec-capable kernel once over DFU',
                ),
                { loader: LINUX_KEXEC_LOADER },
            ),
        );
    }

    await serve(data, serveAddress, async (base) => {
        for (const name of LINUX_KEXEC_FILES) {
            const target = `/tmp/kexec-${name}`;
            const fetched = await shell(
                `busybox wget -q -O ${target} ${base}/${name} && busybox sha256sum ${target}`,
                { host, port, timeout: 120 },
            );
            const expected = sha256Hex(data[name] as Uint8Array);
            const got = fetched.output.split(/\s+/)[0] ?? '';
            if (got !== expected) {
                throw new AppleDfuError(
                    fmt(_('the {name} on the phone does not match (sha256 {got}, want {want})'), {
                        name,
                        got: got === '' ? '-' : got,
                        want: expected,
                    }),
                );
            }
        }
    });

    const files = LINUX_KEXEC_FILES.map((name) => `/tmp/kexec-${name}`).join(' ');
    const loaded = await shell(`${LINUX_KEXEC_LOADER} --load-only ${files}`, { host, port, timeout: 30 });
    if (loaded.status !== 0) {
        throw new AppleDfuError(
            fmt(_('kexec_load failed on the phone: {output}'), { output: loaded.output.trim() }),
        );
    }
    const record: KexecRecord = {
        host,
        zimage_bytes: (data.zImage as Uint8Array).length,
        dtb_bytes: dtb.length,
        old_boot_id: oldId,
        old_version: oldVersion,
        loaded: true,
        booted: false,
    };
    if (options.loadOnly === true) return record;

    // Detached, so the jump happens after this shell connection has closed.
    // The braces keep the "&" from meeting the "; echo" the shell appends.
    await shell(
        `{ busybox setsid busybox sh -c 'busybox sleep 1; exec ${LINUX_KEXEC_LOADER} ${files}' ` +
            '</dev/null >/dev/null 2>&1 & }',
        { host, port, timeout: 10 },
    );

    const started = clock();
    const deadline = started + bootTimeout;
    while (clock() < deadline) {
        await sleep(2.0);
        let answer: ShellRecord;
        try {
            answer = await shell('busybox cat /proc/sys/kernel/random/boot_id; busybox uname -v', {
                host,
                port,
                timeout: 5,
            });
        } catch {
            continue;
        }
        const [newId, newVersion] = bootIdentity(answer.output);
        if (newId !== '' && newId !== oldId) {
            return {
                ...record,
                booted: true,
                new_boot_id: newId,
                new_version: newVersion,
                seconds: Math.round((clock() - started) * 10) / 10,
            };
        }
    }
    throw new AppleDfuError(
        fmt(_('no new boot within {seconds} s; the phone may need DFU'), {
            seconds: Math.trunc(bootTimeout),
        }),
    );
}

/** The SHA-256 of a byte array, as lower case hex. */

/** What deploying the tools needs. */
export interface ToolsOptions {
    readonly sourceDir: string;
    readonly files?: readonly string[];
    readonly host?: string;
    readonly port?: number;
    readonly serveAddress?: string;
    readonly shell?: (command: string, options: ShellOptions) => Promise<ShellRecord>;
    readonly serve?: ServeFiles;
}

/**
 * Copies the bring-up tools from the host to the phone's /tmp over HTTP.
 *
 * /tmp is a RAM filesystem, so every reboot empties it and this runs again
 * after each boot. Each file is checked by its SHA-256 on the phone;
 * executables get the exec bit, data files (`.bin`) do not.
 */
export async function deployTools(options: ToolsOptions): Promise<{ host: string; files: string[] }> {
    const host = options.host ?? LINUX_HOST;
    const port = options.port ?? LINUX_SHELL_PORT;
    const serveAddress = options.serveAddress ?? SERVE_ADDRESS;
    const shell = options.shell ?? ((command, settings) => linuxShell(command, settings));
    const serve = options.serve ?? withServeFiles;

    if (options.files !== undefined) {
        const missing = options.files.filter((name) => !existsSync(join(options.sourceDir, name)));
        if (missing.length > 0) {
            throw new AppleDfuError(
                fmt(_('not found in {dir}: {names}'), { dir: options.sourceDir, names: missing.join(', ') }),
            );
        }
    }
    const names = options.files ?? LINUX_TOOLS;
    const data: Record<string, Uint8Array> = {};
    for (const name of names) {
        const path = join(options.sourceDir, name);
        if (existsSync(path)) data[name] = new Uint8Array(readFileSync(path));
    }
    if (Object.keys(data).length === 0) {
        throw new AppleDfuError(fmt(_('no bring-up tools found in {dir}'), { dir: options.sourceDir }));
    }

    const deployed: string[] = [];
    await serve(data, serveAddress, async (base) => {
        for (const [name, blob] of Object.entries(data)) {
            const target = `/tmp/${name}`;
            const fetched = await shell(
                `busybox wget -q -O ${target} ${base}/${name} && busybox sha256sum ${target}`,
                {
                    host,
                    port,
                    timeout: 120,
                },
            );
            const expected = sha256Hex(blob);
            const got = fetched.output.split(/\s+/)[0] ?? '';
            if (got !== expected) {
                throw new AppleDfuError(
                    fmt(_('the {name} on the phone does not match (sha256 {got}, want {want})'), {
                        name,
                        got: got === '' ? '-' : got,
                        want: expected,
                    }),
                );
            }
            if (!name.endsWith('.bin')) {
                await shell(`chmod +x ${target}`, { host, port, timeout: 10 });
            }
            deployed.push(name);
        }
    });
    return { host, files: deployed };
}
