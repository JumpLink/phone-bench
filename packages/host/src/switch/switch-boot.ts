// Sends the console to its next boot target without a hand on it.
//
// A running Linux that answers on SSH hands the choice to Switchroot's r2p
// driver and warm-reboots into hekate, which acts on it: no RCM and no
// injection. Otherwise the choice waits in the RCM boot queue. The script
// switch-boot.sh in the switch-linux checkout does the same on the same file.
//
// No warm reboot while a root install runs: the console writes its partition
// from the RAM initramfs, and `reboot -f` would leave it half written.

import GLib from 'gi://GLib';

import { BenchError, HEKATE_ENTRY_ID, UsageError, _, fmt } from '@phone-bench/core';

import { runningJobs, sdJobsRoot } from '../jobs.js';
import { withLease } from '../lease.js';
import { appendBootQueue, bootQueuePath } from './boot-queue.js';
import { HOST, ssh } from './root-install.js';
import type { Ssh } from './root-install.js';

export const BOOT_TARGETS = ['id', 'ums', 'menu'] as const;
export type BootTarget = (typeof BOOT_TARGETS)[number];

// The running Linux has no USB port to name it by, so it has a lease of its own.
const LINUX_LEASE = 'switch-linux';

export class SwitchBootError extends BenchError {}

/** What happened to the choice. */
export type SwitchBootRecord =
    | { readonly action: 'rebooted'; readonly line: string; readonly output: readonly string[] }
    | { readonly action: 'queued'; readonly line: string; readonly queue: string };

export interface SwitchBootOptions {
    /** Never tries SSH. */
    readonly queueOnly?: boolean;
    readonly run?: Ssh;
    readonly lease?: typeof withLease;
    readonly queue?: string;
    /** `$SWITCH_SSH_ADDRESS`, else the address of the USB network. */
    readonly address?: string;
    /** Where the root install keeps its job. */
    readonly jobsRoot?: string;
}

interface Choice {
    /** The queue line. */
    readonly line: string;
    /** What the r2p driver takes. Every value is safe inside single quotes. */
    readonly action: string;
    readonly entry: string;
    readonly param: string;
}

function choice(target: string, id: string | undefined): Choice {
    if (target === 'ums') return { line: 'ums sd', action: 'ums', entry: '', param: '0' };
    if (target === 'menu') return { line: 'menu', action: 'bootloader', entry: '', param: '0' };
    if (target !== 'id') throw new UsageError(fmt(_('unknown boot target: {target}'), { target }));
    if (!id) throw new UsageError(_('the target id needs an entry ID'));
    // hekate reads at most 7 characters, and the r2p driver rejects more.
    if (!HEKATE_ENTRY_ID.test(id)) {
        throw new UsageError(
            fmt(_("a hekate entry ID has 1 to 7 ASCII letters, digits, '-' or '_': {id}"), { id }),
        );
    }
    return { line: `id ${id}`, action: 'self', entry: id, param: '0' };
}

// printf, not echo: the unpatched driver counts a newline against the 7 characters.
// The RCM bit is cleared by hand: if the fail-safe armed it, BL31 would skip r2p
// and the console would stop in RCM.
const rebootScript = ({ action, entry, param }: Choice): string => `d=/sys/devices/platform/r2p
test -w $d/action || { echo 'no r2p device' >&2; exit 1; }
printf %s '${action}' > $d/action
[ -z '${entry}' ] || printf %s '${entry}' > $d/entry_id
printf %s '${param}' > $d/param1
if command -v devmem >/dev/null 2>&1; then
  v=$(devmem 0x7000e450 32) && devmem 0x7000e450 32 $((v & ~0x2))
fi
echo "r2p: action=$(cat $d/action) entry_id=$(cat $d/entry_id) param1=$(cat $d/param1)"
(sleep 1; reboot -f) >/dev/null 2>&1 &`;

function sshHost(address: string | undefined): string {
    const override = address ?? GLib.getenv('SWITCH_SSH_ADDRESS');
    return override ? `root@${override}` : HOST;
}

function refuseDuringInstall(root: string): void {
    const install = runningJobs(root).find((job) => job.direction === 'install');
    if (install === undefined) return;
    throw new SwitchBootError(
        fmt(
            _(
                'root install {job} is still writing the console, and a reboot would leave the partition half written; wait for it, or only queue the choice',
            ),
            { job: install.job },
        ),
    );
}

/** Warm-reboots a running Linux into the target, else queues it for the next RCM visit. */
export async function switchBoot(
    target: string,
    id: string | undefined,
    options: SwitchBootOptions = {},
): Promise<SwitchBootRecord> {
    const chosen = choice(target, id);
    const { line } = chosen;
    const queued = (): SwitchBootRecord => {
        const queue = options.queue ?? bootQueuePath();
        appendBootQueue(line, queue);
        return { action: 'queued', line, queue };
    };
    if (options.queueOnly) return queued();

    const { run = ssh, lease = withLease } = options;
    const host = sshHost(options.address);
    return lease(LINUX_LEASE, `phone-bench switch-boot ${line}`, () => {
        refuseDuringInstall(options.jobsRoot ?? sdJobsRoot());
        if (run('true', { host, timeout: 10 }).status !== 0) return queued();
        const result = run(rebootScript(chosen), { host, timeout: 30 });
        const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes).trim();
        // Not queued: the console is up, and the choice may already be half set.
        if (result.status !== 0) {
            throw new SwitchBootError(
                fmt(_('the warm reboot failed: {error}'), {
                    error: decode(result.stderr) || String(result.status),
                }),
            );
        }
        return { action: 'rebooted', line, output: decode(result.stdout).split('\n') };
    });
}
