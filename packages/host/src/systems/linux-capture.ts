// Captures a phone that runs Linux, over SSH: the hardware facts, and no images. Reads only.
//
// THE CONNECTION is that of the backups of Linux phones (`linux/phone.ts`), with its own store of host
// keys. The key of a phone is filed under its host, not under a lease name, because nobody named one.

import { readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

import {
    InstallError,
    BOOTLOADER_LOG_PARTITION,
    LARGEST_LOG_PARTITION,
    LINUX_FACTS,
    LINUX_IDENTITY,
    LINUX_TREE,
    UsageError,
    _,
    bootloaderLogFile,
    cleanLinuxFact,
    cleanLinuxTree,
    describeHardware,
    describeRelease,
    fmt,
    hardwareText,
    isHostKeyRefusal,
    isSshHost,
    linuxCodename,
    readIdentity,
    shellQuote,
} from '@phone-bench/core';
import type { Fact, LinuxIdentity, PhoneCapture, TreeNode } from '@phone-bench/core';

import { Phone } from '../linux/phone.js';
import { writePrivate } from '../private-files.js';
import type { ProgramOptions, ProgramResult } from '../program.js';
import type { LinuxCaptureRequest, StoredCapture } from './api.js';
import { storeBootloaderLogs } from './bootloader-log.js';
import { FACT_MS, HARDWARE_PAGE, LARGEST_FACT, storeCapture } from './capture.js';
import { sha256Text } from './files.js';
import { ASK_MS, readText, stampId } from './partitions.js';
import { messageOf } from './seams.js';
import type { SystemsContext } from './seams.js';

/** Without the partition the answer is empty and good. */
const READ_LOG = `for d in /dev/disk/by-partlabel /dev/block/by-name; do p=$d/${BOOTLOADER_LOG_PARTITION}; [ -e $p ] || continue; cat $p; exit; done`;

/** What `ssh` itself ends with when the connection fails. */
const NO_CONNECTION = 255;
/** The first answer waits for the connection too. */
const CONNECT_MS = 3 * ASK_MS;

/** The end of the connection, which ends the capture: every other question would wait for it again. */
class ConnectionLost extends InstallError {}

/** The host key belongs to the phone, whoever logs in. The name is not readable: it goes into a file name. */
const keyName = (host: string): string =>
    `ssh-${sha256Text(host.slice(host.lastIndexOf('@') + 1)).slice(0, 16)}`;

class LinuxCapture {
    readonly facts = new Map<string, string>();
    readonly names: string[] = [];
    readonly missing: { name: string; error: string }[] = [];
    tree: TreeNode | undefined;

    constructor(
        private readonly ask: (command: string, options: ProgramOptions) => Promise<ProgramResult>,
        private readonly identity: LinuxIdentity,
        private readonly directory: string,
        private readonly onPart: LinuxCaptureRequest['onPart'],
    ) {}

    async run(): Promise<void> {
        const count = LINUX_FACTS.length + 2;
        this.onPart?.(LINUX_TREE.file, 0, count);
        await this.attempt(LINUX_TREE.file, () => this.readTree());
        for (const [index, fact] of LINUX_FACTS.entries()) {
            this.onPart?.(fact.file, index + 1, count);
            await this.attempt(fact.file, () => this.readFact(fact));
        }
        this.onPart?.('bootloader-log', count - 1, count);
        await this.attempt('bootloader-log', () => this.readBootloaderLogs());
    }

    private async attempt(name: string, step: () => Promise<readonly string[] | void>): Promise<void> {
        try {
            this.names.push(...((await step()) ?? [name]));
        } catch (error) {
            if (error instanceof ConnectionLost) throw error;
            this.missing.push({ name, error: cleanLinuxFact('', messageOf(error), this.identity) });
        }
    }

    private async readFact({ file, command }: Fact): Promise<void> {
        const path = join(this.directory, file);
        const { text, result } = await readText((options) => this.ask(command, options), {
            path,
            maxBytes: LARGEST_FACT,
            timeoutMs: FACT_MS,
        });
        // Half a list would turn into chips that are missing.
        if (result.status === -1) throw new InstallError(_('the answer took too long or was too large'));
        if (text.trim() === '') {
            throw new InstallError(result.stderr.trim().split('\n')[0] || _('it is empty or too large'));
        }
        const clean = cleanLinuxFact(file, text, this.identity);
        writePrivate(path, clean);
        this.facts.set(file, clean);
    }

    /** The names of the files; none on a phone whose bootloader keeps no log. */
    private async readBootloaderLogs(): Promise<string[]> {
        const { secrets } = this.identity;
        const clean = (text: string): string => cleanLinuxFact('', text, this.identity);
        const logs = await storeBootloaderLogs(this.directory, { secrets, clean }, async (path) => {
            const result = await this.ask(READ_LOG, {
                timeoutMs: FACT_MS,
                stdoutPath: path,
                maxFileBytes: LARGEST_LOG_PARTITION,
            });
            if (result.ok) return statSync(path).size > 0;
            throw new InstallError(
                result.stderr.trim().split('\n')[0] || _('the phone does not let the bench read this'),
            );
        });
        return logs.map(bootloaderLogFile);
    }

    private async readTree(): Promise<void> {
        const path = join(this.directory, LINUX_TREE.file);
        try {
            const { stderr } = await this.ask(LINUX_TREE.command, {
                timeoutMs: FACT_MS,
                stdoutPath: path,
                maxFileBytes: LARGEST_FACT,
            });
            if (statSync(path).size === 0) {
                throw new InstallError(
                    stderr.trim().split('\n')[0] || _('the phone does not let the bench read this'),
                );
            }
            const { bytes, tree } = cleanLinuxTree(new Uint8Array(readFileSync(path)), this.identity);
            writePrivate(path, bytes);
            this.tree = tree;
        } catch (error) {
            // Nothing stays that was not cleaned.
            rmSync(path, { force: true });
            throw error;
        }
    }
}

/** See `SystemsBackend.captureLinux`. */
export async function captureLinux(
    context: SystemsContext,
    { host, codename: given, strictHostKey = false, acceptNewHostKey = false, onPart }: LinuxCaptureRequest,
): Promise<StoredCapture> {
    if (!isSshHost(host)) throw new UsageError(fmt(_('not a host: {host}'), { host }));
    const device = keyName(host);
    const phone = new Phone({
        host,
        device,
        knownHostsDirectory: context.knownHostsRoot,
        strictHostKey,
        acceptNewHostKey,
    });
    const ask = async (command: string, options: ProgramOptions): Promise<ProgramResult> => {
        // The shell of the person can be any; the programs for root are not in the path of everybody.
        const line = `sh -c ${shellQuote(`PATH=$PATH:/usr/sbin:/sbin; ${command}`)}`;
        const result = await context.run(phone.argv(line), options);
        if (result.status === NO_CONNECTION) {
            if (isHostKeyRefusal(result.stderr)) {
                throw new ConnectionLost(
                    strictHostKey
                        ? _(
                              'the bench does not know the host key of this phone, or it changed. A person has to run system-capture --ssh with this host at a terminal.',
                          )
                        : _(
                              'the host key of this phone is not the one the bench stored. If you installed a new system on it, run the command again with --accept-new-host-key.',
                          ),
                );
            }
            throw new ConnectionLost(
                fmt(_('ssh does not reach the phone: {reason}'), {
                    reason: result.stderr.trim().slice(-400) || '-',
                }),
            );
        }
        return result;
    };
    // The lease guards the file with the host key; the phone itself is only read.
    return context.lease(device, 'phone-bench system-capture --ssh', async () => {
        const answer = await ask(LINUX_IDENTITY, { timeoutMs: CONNECT_MS });
        // Without it the bench would not know which names to take out.
        if (!/^uid=\d+$/m.test(answer.stdout)) {
            throw new InstallError(
                answer.stderr.trim() || _('the phone does not answer like a Linux system'),
            );
        }
        const identity = readIdentity(answer.stdout);
        const codename = linuxCodename(identity, context.models, given);
        const { createdAt, id } = stampId(`${codename}-linux`);
        return storeCapture(context, id, async (staging) => {
            const made = new LinuxCapture(ask, identity, staging, onPart);
            await made.run();
            if (made.names.length === 0) {
                throw new InstallError(
                    made.missing[0]?.error ?? _('the phone does not let the bench read this'),
                );
            }
            const capture: PhoneCapture = {
                kind: 'linux',
                codename,
                system: describeRelease(made.facts),
                drivers: '',
                createdAt,
                root: identity.root,
                images: [],
                facts: made.names,
                missing: made.missing,
            };
            const page = hardwareText(capture, describeHardware(made.facts, made.tree));
            writePrivate(join(staging, HARDWARE_PAGE), page);
            return capture;
        });
    });
}
