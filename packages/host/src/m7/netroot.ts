// The host's NFS export of the M7's network root, and the status that shows it.

import GLib from 'gi://GLib';
import { statSync } from 'node:fs';
import { join } from 'node:path';

import { BenchError, M7Error, _, fmt } from '@phone-bench/core';
import type { M7UsbState } from '@phone-bench/core';

import { leaseHolder } from '../lease.js';
import { runProgram } from '../program.js';
import { M7_LEASE_ID, readM7UsbState } from './bench.js';

export const NETROOT_ACTIONS = ['start', 'stop', 'status'] as const;
export type NetrootAction = (typeof NETROOT_ACTIONS)[number];

export interface NetrootRecord {
    readonly action: NetrootAction;
    readonly rc: number;
    readonly output: readonly string[];
}

/** The export script in the checkout of the M7's bring-up. */
function exportScript(): string {
    const repository = GLib.getenv('M7_REPO');
    if (!repository) {
        throw new M7Error(_('M7_REPO is not set; it names the linux-m7 checkout with tools/m7/netroot'));
    }
    const script = join(repository, 'tools/m7/netroot/export.sh');
    let found = false;
    try {
        found = statSync(script).isFile();
    } catch {
        // Reported below.
    }
    if (!found) throw new M7Error(fmt(_('{script} is missing (set M7_REPO)'), { script }));
    return script;
}

/**
 * Starts, stops or reports the export.
 *
 * Stopping it is also how to break a handover crash loop: the next boot's
 * mount fails and the initramfs keeps its shell.
 */
export function m7Netroot(action: NetrootAction, run = runProgram): NetrootRecord {
    if (!NETROOT_ACTIONS.includes(action)) {
        throw new M7Error(fmt(_('unknown netroot action {action}'), { action }));
    }
    const result = run([exportScript(), action], { timeoutMs: 180_000 });
    const lines = `${result.stdout}${result.stderr}`.trim().split('\n').filter(Boolean);
    // `status` answers with its exit code; -1 means the script did not run to its end.
    if (result.status !== 0 && (action !== 'status' || result.status === -1)) {
        throw new M7Error(lines.slice(-5).join('\n'));
    }
    return { action, rc: result.status, output: lines.slice(-6) };
}

/** Where the phone is, who leases it and what the export says. Changes nothing. */
export function m7Status(
    usbState: () => M7UsbState = readM7UsbState,
    run = runProgram,
): M7UsbState & { lease: string | null; netroot: readonly string[] | string } {
    let netroot: readonly string[] | string;
    try {
        netroot = m7Netroot('status', run).output;
    } catch (error) {
        if (!(error instanceof BenchError)) throw error;
        netroot = `unknown: ${error.message}`;
    }
    return { ...usbState(), lease: leaseHolder(M7_LEASE_ID), netroot };
}
