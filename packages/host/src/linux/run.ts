// What the CLI, the MCP tools and the background job share: the checked
// parameters, the lease around the work, and the job itself.

import GLib from 'gi://GLib';
import { readFileSync } from 'node:fs';

import { BackupError, KNOWN_SOURCES, NotFound, _, fmt, isFingerprint, mergeSources } from '@phone-bench/core';
import type { FetchBytes, PackageSources } from '@phone-bench/core';

import { httpRequest } from '../http.js';
import { sdJobsRoot, startJob } from '../jobs.js';
import type { JobSpec, JobStatus, SpawnWorker } from '../jobs.js';
import { withLease } from '../lease.js';
import { planKeyring, rekeyKeyring } from './keyring.js';
import { Phone } from './phone.js';
import type { Holder, Runner, Say } from './phone.js';
import {
    planRestore,
    requireRestoreConfirmation,
    restoreConfirmationOf,
    restoreSnapshot,
} from './restore.js';
import { planSnapshot, takeSnapshot } from './snapshot.js';

/** The `worker` of a job that runs `linuxWorker`. */
export const LINUX_WORKER = 'linux';

const ACTIONS = ['snapshot', 'restore', 'keyring'] as const;
export type LinuxAction = (typeof ACTIONS)[number];

/** The parameters as a job's spec stores them. They name password files, never a password. */
export interface LinuxParams {
    readonly action: LinuxAction;
    readonly host: string;
    readonly device: string;
    readonly path?: string;
    readonly dry_run?: boolean;
    readonly no_verify?: boolean;
    readonly allow_unverified_packages?: boolean;
    readonly excludes?: readonly string[];
    readonly sources_file?: string;
    readonly old_password_file?: string;
    readonly new_password_file?: string;
    readonly sudo_password_file?: string | null;
    readonly accept_new_host_key?: boolean;
    readonly host_key_fingerprint?: string;
    /** Trust no host key on first contact; the MCP tools set it. */
    readonly strict_host_key?: boolean;
    /** A restore: the `confirm` text of its dry run. */
    readonly confirm?: string;
}

/** The parameters as a caller gives them, before the check. */
export type LinuxRequest = Partial<LinuxParams> & Pick<LinuxParams, 'action'>;

/** Checks the parameters and fills in the sudo password file from `$SUDO_PW_FILE`. */
export function linuxParams(request: LinuxRequest): LinuxParams {
    const { action } = request;
    if (!ACTIONS.includes(action)) {
        throw new BackupError(fmt(_('action is one of {actions}'), { actions: ACTIONS.join(', ') }));
    }
    const needed = ['host', 'device', action === 'keyring' ? 'old_password_file' : 'path'] as const;
    for (const name of needed) {
        if (!request[name as keyof LinuxRequest]) {
            throw new BackupError(fmt(_('{name} is required'), { name }));
        }
    }
    const fingerprint = request.host_key_fingerprint;
    if (fingerprint !== undefined && (!request.accept_new_host_key || !isFingerprint(fingerprint))) {
        throw new BackupError(
            _('host_key_fingerprint goes with accept_new_host_key and reads SHA256: and 43 characters'),
        );
    }
    if (request.path && !request.path.startsWith('/')) {
        throw new BackupError(fmt(_('path must be absolute: {path}'), { path: request.path }));
    }
    const given = Object.fromEntries(Object.entries(request).filter(([, value]) => value !== undefined));
    return {
        ...(given as unknown as LinuxParams),
        sudo_password_file: request.sudo_password_file || GLib.getenv('SUDO_PW_FILE') || null,
    };
}

/** Where the work leaves the process; a test replaces each part. */
export interface LinuxSeams {
    readonly runner?: Runner;
    readonly holder?: Holder;
    readonly fetch?: FetchBytes;
    readonly say?: Say;
    readonly lease?: typeof withLease;
    /** Default: `~/.config/phone-bench/known_hosts.d`. */
    readonly knownHostsDirectory?: string;
}

/** The record of a run: the plan of a dry run, or what the action did. */
export interface LinuxRecord {
    readonly action: LinuxAction;
    readonly dry_run: boolean;
    readonly plan?: readonly string[];
    readonly ok?: boolean;
    readonly [key: string]: unknown;
}

function planOf(params: LinuxParams): string[] {
    const { action, device, path = '' } = params;
    const forget = params.accept_new_host_key
        ? [fmt(_('forget the stored host key of {device} and store the one the phone shows'), { device })]
        : [];
    if (action === 'snapshot') return [...forget, ...planSnapshot(device, path, params.excludes)];
    if (action === 'restore')
        return [...forget, ...planRestore(device, path, params.no_verify, params.allow_unverified_packages)];
    return [...forget, ...planKeyring(device)];
}

/** The sources map a person passed now, checked; empty without one. */
function loadOwnSources(path: string | undefined): PackageSources {
    if (!path) return {};
    let extra: unknown;
    try {
        extra = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
        throw new BackupError(
            fmt(_('cannot read the sources map {path}: {error}'), { path, error: String(error) }),
        );
    }
    mergeSources(extra);
    return extra as PackageSources;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

/**
 * Downloads the files of package sources with `request`.
 *
 * Redirects are followed by hand: an https URL must not end on plain http,
 * where anyone on the path could swap the deb or its checksum.
 */
export function packageDownloader(request: typeof httpRequest = httpRequest): FetchBytes {
    return async (url) => {
        const failed = (error: string): BackupError =>
            new BackupError(fmt(_('download of {url} failed: {error}'), { url, error }));
        let current = url;
        for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
            let response;
            try {
                response = await request({
                    method: 'GET',
                    url: current,
                    headers: { 'User-Agent': 'phone-bench' },
                    timeoutMs: 60_000,
                    noRedirect: true,
                });
            } catch (error) {
                throw failed(error instanceof Error ? error.message : String(error));
            }
            const location = response.headers.location;
            if (REDIRECTS.has(response.status) && location !== undefined) {
                const next = GLib.Uri.resolve_relative(current, location, GLib.UriFlags.NONE);
                if (url.startsWith('https://') && !next.startsWith('https://')) {
                    throw failed(fmt(_('it redirects to {target}, which is not https'), { target: next }));
                }
                current = next;
                continue;
            }
            if (response.status === 404) throw new NotFound(url);
            if (response.status < 200 || response.status >= 300) throw failed(`HTTP ${response.status}`);
            return response.body;
        }
        throw failed(_('too many redirects'));
    };
}

/** Downloads a file of a package source. */
export const downloadBytes: FetchBytes = packageDownloader();

/** Runs one action, or answers its plan. Holds the phone's lease while it touches it. */
export async function runLinux(params: LinuxParams, seams: LinuxSeams = {}): Promise<LinuxRecord> {
    const { action, path = '' } = params;
    const plan = planOf(params);
    if (params.dry_run) {
        if (action !== 'restore') return { action, dry_run: true, plan };
        return { action, dry_run: true, plan, confirm: restoreConfirmationOf(params.device, path) };
    }
    if (action === 'restore') requireRestoreConfirmation(params.device, path, params.confirm);
    const { lease = withLease, fetch = downloadBytes } = seams;
    const phone = new Phone({
        ...seams,
        host: params.host,
        device: params.device,
        sudoPasswordFile: params.sudo_password_file,
        acceptNewHostKey: params.accept_new_host_key,
        hostKeyFingerprint: params.host_key_fingerprint,
        strictHostKey: params.strict_host_key,
    });
    const ownSources = loadOwnSources(params.sources_file);
    const sources = { ...KNOWN_SOURCES, ...ownSources };
    const result = await lease<object>(params.device, `phone-bench linux-${action}`, () => {
        if (action === 'snapshot') return takeSnapshot(phone, path, { excludes: params.excludes, sources });
        if (action === 'restore') {
            return restoreSnapshot(phone, path, {
                noVerify: params.no_verify,
                allowUnverified: params.allow_unverified_packages,
                ownSources,
                fetch,
            });
        }
        return rekeyKeyring(phone, params.old_password_file as string, params.new_password_file);
    });
    return { action, dry_run: false, ...result };
}

/** Starts a long transfer as a background job; a dry run answers its plan at once. */
export async function startLinuxJob(
    params: LinuxParams,
    root: string = sdJobsRoot(),
    spawn?: SpawnWorker,
): Promise<object> {
    if (params.dry_run) return runLinux(params);
    // Refused before the job starts, so the caller hears it at once.
    if (params.action === 'restore')
        requireRestoreConfirmation(params.device, params.path ?? '', params.confirm);
    const label = `linux-${params.action}`;
    const { device, path = '' } = params;
    const spec = { worker: LINUX_WORKER, direction: label, device, source: path, dest: path, params };
    return startJob(root, label, spec, spawn);
}

/** The work of such a job. */
export async function linuxWorker(spec: JobSpec, seams: LinuxSeams = {}): Promise<JobStatus> {
    const report = await runLinux(spec.params as LinuxParams, seams);
    return { state: report.ok === false ? 'failed' : 'done', report };
}
