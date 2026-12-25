// Saves the drivers, the firmware and the hardware facts of a phone, for somebody who
// brings another system to it. Reads the phone, never writes it.
//
// WITHOUT ROOT there are no images. The driver files most phones let a shell read, so the
// bench takes those: that way the system of a maker is kept before another one replaces it.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

import {
    BINARY_FACTS,
    DRIVER_DIRECTORIES,
    InstallError,
    TEXT_FACTS,
    _,
    cleanFact,
    cleanText,
    describeHardware,
    describeSystem,
    hardwareText,
    imageKind,
    maskBytes,
    parseDeviceTree,
} from '@phone-bench/core';
import type { CapturedImage, Fact, PhoneCapture, TreeNode } from '@phone-bench/core';

import { readPrivate, writePrivate } from '../private-files.js';
import type { ProgramOptions, ProgramResult } from '../program.js';
import type { StoredCapture } from './api.js';
import { isBackedUp, saveUnique } from './backup.js';
import type { BackupOptions } from './backup.js';
import { Sha256, hashInto } from './files.js';
import {
    ASK_MS,
    LIST,
    READ_MS,
    captureId,
    copyPartition,
    parsePartitions,
    withPhone,
    withRoot,
} from './partitions.js';
import type { AsRoot } from './partitions.js';
import type { SeenPhone } from './phones.js';
import { messageOf } from './seams.js';
import type { SystemsContext } from './seams.js';

const GB = 1024 ** 3;
/** The drivers of a new phone take 2 GB. */
const LARGEST_IMAGE = 4 * GB;
const LARGEST_FILES = 6 * GB;
/** The log and the device tree take 1 MB, the cameras half of it. */
const LARGEST_FACT = 8 * 1024 * 1024;
const SPARE_BYTES = GB;
/** The camera service of a phone with five cameras writes half a megabyte. */
const FACT_MS = 60_000;

const DRIVER_FILES = 'driver-files.tar';
export const HARDWARE_PAGE = 'hardware.md';
export const MANIFEST = 'capture.json';

/** One capture that is being made. */
class Capture {
    readonly images: CapturedImage[] = [];
    readonly facts = new Map<string, string>();
    readonly names: string[] = [];
    readonly missing: { name: string; error: string }[] = [];
    files: PhoneCapture['files'];
    tree: TreeNode | undefined;
    private readonly secrets: readonly string[];
    private readonly target: string;

    constructor(
        private readonly context: SystemsContext,
        private readonly phone: SeenPhone,
        private readonly directory: string,
        /** undefined without root. */
        private readonly asRoot: AsRoot | undefined,
        private readonly options: BackupOptions,
    ) {
        this.target = phone.target;
        // adb names the phone by its serial when it loses it.
        this.secrets = [phone.target, phone.facts.serial ?? ''].filter(Boolean);
    }

    /** Facts first: they are quick, and they are there even when the cable is pulled at the images. */
    async run(): Promise<void> {
        const found = await this.findImages();
        const needed = found.reduce((sum, { bytes }) => sum + bytes, SPARE_BYTES);
        const files = found.every(({ partition }) => imageKind(partition) !== 'drivers');
        if (this.context.freeBytes(this.directory) < needed + (files ? LARGEST_FILES : 0)) {
            throw new InstallError(_('there is not enough space on this computer for the backup'));
        }
        const steps: [string, () => Promise<void>][] = [
            ...BINARY_FACTS.map((fact): [string, () => Promise<void>] => [
                fact.file,
                () => this.binaryFact(fact),
            ]),
            ...TEXT_FACTS.map((fact): [string, () => Promise<void>] => [
                fact.file,
                () => this.textFact(fact),
            ]),
            ...found.map((one): [string, () => Promise<void>] => [one.partition, () => this.image(one)]),
            ...(files ? [[DRIVER_FILES, () => this.driverFiles()] as [string, () => Promise<void>]] : []),
        ];
        for (const [index, [name, step]] of steps.entries()) {
            this.options.checkCancelled?.();
            this.options.onPart?.(name, index, steps.length);
            await this.attempt(name, step);
        }
    }

    /** One part that fails does not end the capture; the description names it. */
    async attempt(name: string, step: () => Promise<unknown>): Promise<void> {
        try {
            await step();
        } catch (error) {
            this.missing.push({ name, error: cleanText(messageOf(error), this.secrets) });
        }
    }

    private async findImages(): Promise<ReturnType<typeof parsePartitions>> {
        if (this.asRoot === undefined) return [];
        const { stdout } = await this.shell(LIST, ASK_MS);
        const slot = this.phone.facts.currentSlot;
        return parsePartitions(stdout, (name) => imageKind(name, slot) !== undefined, LARGEST_IMAGE);
    }

    private shell(command: string, timeoutMs: number, output: ProgramOptions = {}): Promise<ProgramResult> {
        const line = this.asRoot?.(command) ?? command;
        return this.context.adb.run(['-s', this.target, 'shell', line], { ...output, timeoutMs });
    }

    /** Sends the output of a command into a file. */
    private async fetch(command: string, name: string, maxFileBytes: number): Promise<string> {
        const file = join(this.directory, name);
        const line = `${command} 2>/dev/null`;
        const read = await this.context.adb.run(
            ['-s', this.target, 'exec-out', this.asRoot?.(line) ?? line],
            { timeoutMs: READ_MS, stdoutPath: file, maxFileBytes },
        );
        const { size } = statSync(file);
        if (size > 0 && size < maxFileBytes) return file;
        rmSync(file, { force: true });
        throw new InstallError(read.stderr.trim() || _('the phone does not let the bench read this'));
    }

    private async binaryFact({ file, command }: Fact): Promise<void> {
        const path = await this.fetch(command, file, LARGEST_FACT);
        if (file.endsWith('.dtb')) {
            try {
                // The bootloader puts the serial into it.
                const bytes = maskBytes(new Uint8Array(readFileSync(path)), this.secrets);
                this.tree = parseDeviceTree(bytes);
                writePrivate(path, bytes);
            } catch (error) {
                rmSync(path);
                throw error;
            }
        }
        this.names.push(file);
    }

    private async textFact({ file, command }: Fact): Promise<void> {
        const path = join(this.directory, file);
        // The phone decides how much it sends; it must not fill the memory.
        const { stderr } = await this.shell(command, FACT_MS, {
            stdoutPath: path,
            maxFileBytes: LARGEST_FACT,
        });
        const { size } = statSync(path);
        const answer = size < LARGEST_FACT ? readFileSync(path, 'utf8') : '';
        rmSync(path);
        if (answer.trim() === '') {
            throw new InstallError(
                stderr.trim().split('\n')[0] || _('the phone does not let the bench read this'),
            );
        }
        const text = cleanFact(file, answer, this.secrets);
        writePrivate(path, text);
        this.facts.set(file, text);
        this.names.push(file);
    }

    private async image(one: { partition: string; path: string; bytes: number }): Promise<void> {
        const file = join(this.directory, `${one.partition}.img`);
        try {
            const { partition, bytes, sha256, empty } = await copyPartition(
                this.context,
                this.target,
                this.asRoot as AsRoot,
                one,
                file,
            );
            if (empty) return;
            this.images.push({ partition, kind: imageKind(partition) ?? 'firmware', bytes, sha256 });
            // Half of an image is often zeros; as holes they take no space. Not every disk can do that.
            await this.context.run(['fallocate', '--dig-holes', file], { timeoutMs: READ_MS });
        } catch (error) {
            rmSync(file, { force: true });
            throw error;
        }
    }

    private async driverFiles(): Promise<void> {
        const command = `tar -cf - -C / ${DRIVER_DIRECTORIES.join(' ')}`;
        const path = await this.fetch(command, DRIVER_FILES, LARGEST_FILES);
        // Files a shell may not read make the tar of the phone fail, so its end says nothing.
        const listed = await this.context.run(['tar', '-tf', path], { timeoutMs: READ_MS });
        if (!listed.ok) {
            rmSync(path);
            throw new InstallError(_('the files of the drivers did not arrive in full'));
        }
        const sha256 = (await hashInto(new Sha256(), path)).hex();
        this.files = { name: DRIVER_FILES, bytes: statSync(path).size, sha256 };
    }
}

/** See `SystemsBackend.capture`. */
export const capturePhone = (
    context: SystemsContext,
    port: string,
    options: BackupOptions = {},
): Promise<StoredCapture> =>
    withPhone(context, port, 'phone-bench system-capture', async (phone) => {
        const { codename, createdAt, id } = captureId(phone);
        const root = context.capturesRoot;
        mkdirSync(root, { recursive: true, mode: 0o700 });
        const staging = join(root, `${id}.partial`);
        mkdirSync(staging, { mode: 0o700 });
        try {
            const work = async (asRoot?: AsRoot): Promise<StoredCapture> => {
                // The calibration is the half of a driver that only this phone has.
                const made = new Capture(context, phone, staging, asRoot, options);
                if (asRoot !== undefined && !isBackedUp(context, phone.facts.serial)) {
                    await made.attempt('system-backup', () => saveUnique(context, phone, options));
                }
                await made.run();
                if (made.names.length === 0) {
                    throw new InstallError(
                        made.missing[0]?.error ?? _('the phone does not let the bench read this'),
                    );
                }
                const capture: PhoneCapture = {
                    codename,
                    ...describeSystem(made.facts),
                    createdAt,
                    root: asRoot !== undefined,
                    images: made.images,
                    ...(made.files !== undefined && { files: made.files }),
                    facts: made.names,
                    missing: made.missing,
                };
                const page = hardwareText(capture, describeHardware(made.facts, made.tree));
                writePrivate(join(staging, HARDWARE_PAGE), page);
                writePrivate(join(staging, MANIFEST), JSON.stringify(capture, null, 2));
                const path = join(root, id);
                renameSync(staging, path);
                return { id, path, capture };
            };
            return await withRoot(context, phone, work, () => work());
        } finally {
            rmSync(staging, { recursive: true, force: true });
        }
    });

/** The newest first. A directory without a readable description is left out. */
export function listCaptures({ capturesRoot }: Pick<SystemsContext, 'capturesRoot'>): StoredCapture[] {
    if (!existsSync(capturesRoot)) return [];
    const captures: StoredCapture[] = [];
    for (const id of readdirSync(capturesRoot)) {
        if (id.endsWith('.partial')) continue;
        const path = join(capturesRoot, id);
        try {
            const capture = JSON.parse(readPrivate(join(path, MANIFEST)) ?? '') as PhoneCapture;
            if (typeof capture.createdAt === 'string' && Array.isArray(capture.facts))
                captures.push({ id, path, capture });
        } catch {
            continue;
        }
    }
    return captures.sort((a, b) => b.capture.createdAt.localeCompare(a.capture.createdAt));
}

/** The page about the hardware, made anew from the facts: the bench knows more chips by and by. */
export function hardwarePage({ path, capture }: StoredCapture): string {
    const facts = new Map(
        TEXT_FACTS.filter(({ file }) => capture.facts.includes(file)).map(({ file }) => [
            file,
            readPrivate(join(path, file)) ?? '',
        ]),
    );
    const tree = BINARY_FACTS.map(({ file }) => file).find((file) => file.endsWith('.dtb')) ?? '';
    const bytes = capture.facts.includes(tree) ? readFileSync(join(path, tree)) : undefined;
    return hardwareText(
        capture,
        describeHardware(facts, bytes === undefined ? undefined : parseDeviceTree(new Uint8Array(bytes))),
    );
}
