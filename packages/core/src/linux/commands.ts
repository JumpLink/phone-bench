// The command lines that run on the phone.
//
// The tar and dpkg commands are those of the Python prototype, byte for byte:
// the archives a snapshot holds depend on every tar flag. linux.spec.ts pins
// them. The ssh options are not: Python trusted any host key.

import { sha256Hex } from '../apple-dfu.js';
import { _, fmt } from '../i18n.js';
import { shellQuote } from '../shell.js';
import { base64Decode, base64Encode } from '../xiaomi/base64.js';
import { BackupError } from './errors.js';

// A changed host key is refused, and only the file phone-bench owns is read or
// written. Without `strict`, a phone never seen before is trusted on first
// contact; with it, only a key already stored is.
const SSH_OPTIONS = [
    'BatchMode=yes',
    // The phone gets nothing of this computer, whatever ~/.ssh/config says for the host.
    'ForwardAgent=no',
    'ForwardX11=no',
    'ClearAllForwardings=yes',
    'GlobalKnownHostsFile=/dev/null',
    'HashKnownHosts=no',
    'CheckHostIP=no',
    'LogLevel=ERROR',
    'ConnectTimeout=10',
    'ServerAliveInterval=15',
    'ServerAliveCountMax=8',
].flatMap((option) => ['-o', option]);

const HOST = /^[A-Za-z0-9_][A-Za-z0-9._@:-]*$/;
/** The lease names of host/lease.ts. */
const DEVICE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Where ssh finds the host key of one phone. */
export interface SshTarget {
    readonly host: string;
    /** The name the key is filed under, from the lease name: a phone keeps it when its address changes. */
    readonly alias: string;
    readonly knownHostsFile: string;
    /** Trust no key on first contact. */
    readonly strict?: boolean;
}

/** What a snapshot leaves out: everything the phone can build or download again. */
export const HOME_EXCLUDES: readonly string[] = [
    '/.cache/',
    '/.npm/',
    '/.local/share/flatpak/',
    '/.local/share/Trash/',
];

const SYSTEM_PATHS = [
    'etc/apt/apt.conf.d',
    'etc/apt/preferences.d',
    'etc/apt/sources.list.d',
    'etc/default',
    'etc/fstab',
    'etc/gdm3',
    'etc/hostname',
    'etc/hosts',
    'etc/machine-id',
    'etc/ModemManager',
    'etc/NetworkManager/system-connections',
    'etc/ssh/sshd_config.d',
    'etc/ssh/ssh_host_*',
    'etc/sudoers.d',
    'etc/udev/rules.d',
    'etc/systemd/system',
    'var/lib/AccountsService',
    'var/lib/bluetooth',
];

/** Where a restore puts the old login keyring; the keyring step takes it from there. */
export const KEYRING_RESTORED = '.local/share/keyrings/atollrestored.keyring';

/** The environment a `systemctl --user` over SSH needs. */
export const USER_ENV = 'XDG_RUNTIME_DIR=/run/user/$(id -u)';

/** Whether this can be an ssh target; one that starts with `-` would be an option. */
export const isSshHost = (host: string): boolean => HOST.test(host);

/** The host key alias of a phone. */
export function hostKeyAlias(device: string): string {
    if (!DEVICE.test(device)) throw new BackupError(fmt(_('invalid device identity: {id}'), { id: device }));
    return `phone-bench-${device}`;
}

/** The `-o` value that names the known_hosts file. ssh splits it at blanks and expands `%` and `~`. */
function knownHostsOption(path: string): string {
    if (!path.startsWith('/') || /["\\\p{Cc}]/u.test(path)) {
        throw new BackupError(fmt(_('unusable known_hosts path: {path}'), { path }));
    }
    return `UserKnownHostsFile="${path.replaceAll('%', '%%')}"`;
}

export function sshArgv(target: SshTarget, command: string): string[] {
    const own = [
        `StrictHostKeyChecking=${target.strict ? 'yes' : 'accept-new'}`,
        knownHostsOption(target.knownHostsFile),
        `HostKeyAlias=${target.alias}`,
    ].flatMap((option) => ['-o', option]);
    return ['ssh', ...SSH_OPTIONS, ...own, target.host, command];
}

/** What ssh prints when a known host shows another key. */
export const isHostKeyRefusal = (stderr: string): boolean =>
    /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/.test(stderr);

/** Prints the host keys the phone has on disk; after a restore they are the snapshot's. */
export const HOST_KEYS_COMMAND = 'cat /etc/ssh/ssh_host_*_key.pub 2> /dev/null || true';

const KEY =
    /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) ([A-Za-z0-9+/]+={0,3})(?: .*)?$/;

/** known_hosts lines for the public keys in `text`, filed under `alias`. Anything else is dropped. */
export function knownHostsLines(alias: string, text: string): string[] {
    const lines: string[] = [];
    for (const line of text.split('\n')) {
        const match = KEY.exec(line.trim());
        if (match) lines.push(`${alias} ${match[1]} ${match[2]}`);
    }
    return lines;
}

/** Runs nothing: the first connection to a new key, before anything else is sent. */
export const PROBE_COMMAND = 'true';

const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;

/** Whether this is a fingerprint as `ssh-keygen -lf` prints it. */
export const isFingerprint = (text: string): boolean => FINGERPRINT.test(text);

/** One stored host key: its known_hosts line, its type and its `SHA256:` fingerprint. */
export interface HostKey {
    readonly line: string;
    readonly type: string;
    readonly fingerprint: string;
}

/** The keys filed under `alias`. */
export function hostKeyFingerprints(text: string, alias: string): HostKey[] {
    const found: HostKey[] = [];
    for (const line of text.split('\n')) {
        const [name, type, blob] = line.split(/\s+/);
        if (name !== alias || type === undefined || blob === undefined) continue;
        let key: Uint8Array;
        try {
            key = base64Decode(blob);
        } catch {
            continue;
        }
        const digest = Uint8Array.from(sha256Hex(key).match(/../g) ?? [], (byte) => parseInt(byte, 16));
        const fingerprint = `SHA256:${base64Encode(digest).replace(/=+$/, '')}`;
        found.push({ line: `${alias} ${type} ${blob}`, type, fingerprint });
    }
    return found;
}

/** A known_hosts text without the lines of `alias`. */
export function forgetHost(text: string, alias: string): string {
    const kept = text.split('\n').filter((line) => line !== '' && line.split(/\s+/)[0] !== alias);
    return kept.map((line) => `${line}\n`).join('');
}

/** `sh -c SCRIPT sh ARGS` as root; sudo reads the password as the first line of stdin. */
export function sudoCommand(
    script: string,
    args: readonly string[] = [],
    env: Readonly<Record<string, string>> = {},
): string {
    const assignments = Object.entries(env).map(([name, value]) => `${name}=${shellQuote(value)}`);
    const words = ["sudo -S -p ''"];
    if (assignments.length > 0) words.push('env', ...assignments);
    return [...words, 'sh -c', shellQuote(script), 'sh', ...args.map(shellQuote)].join(' ');
}

const bare = (exclude: string): string => exclude.replace(/^\/+|\/+$/g, '');

/** Prints the size of the home directory in bytes. */
export function homeSizeCommand(home: string, excludes: readonly string[]): string {
    const flags = excludes.map((exclude) => shellQuote(`--exclude=${home}/${bare(exclude)}`)).join(' ');
    return `du -sb ${flags} ${shellQuote(home)} | cut -f1`;
}

/** Writes the home directory to stdout as a tar. Exit 1 is "a file changed while it was read": normal for a running session. */
export function homeTarCommand(home: string, excludes: readonly string[]): string {
    const flags = excludes.map((exclude) => shellQuote(`--exclude=./${bare(exclude)}`)).join(' ');
    const script =
        `tar -C ${shellQuote(home)} -cpf - --xattrs --acls --numeric-owner --ignore-failed-read ` +
        `${flags} .; [ $? -le 1 ]`;
    return `sh -c ${shellQuote(script)}`;
}

/** Writes the files that carry the system's identity to stdout as a tar. Runs as root. */
export const SYSTEM_TAR_SCRIPT =
    `cd / && tar -cpf - --numeric-owner --ignore-failed-read ${SYSTEM_PATHS.join(' ')} ` +
    '2> /dev/null; [ $? -le 1 ]';

/** Unpacks the home tar from stdin. The login keyring lands under another name: it still has the old password. */
export function homeUntarCommand(home: string): string {
    const transform = `s#^\\./\\.local/share/keyrings/login\\.keyring$#./${KEYRING_RESTORED}#`;
    return `tar -C ${shellQuote(home)} -xpf - --numeric-owner --xattrs --acls --transform=${shellQuote(transform)}`;
}

/** Holds a sleep and idle inhibitor for as long as its stdin is open; prints `held` once it has it. */
export const inhibitCommand = (why: string): string =>
    `systemd-inhibit --what=sleep:idle --who=phone-bench --why=${shellQuote(why)} --mode=block ` +
    "sh -c 'echo held; cat > /dev/null'";

export const INSTALLED_COMMAND =
    "dpkg-query -W -f '${Package}\\t${Version}\\t${Architecture}\\t${db:Status-Abbrev}\\n'";
export const POLICY_COMMAND = "dpkg-query -W -f '${Package}\\n' | xargs apt-cache policy 2> /dev/null";

/** Lists the Flatpak apps; prints nothing on a phone without Flatpak. */
export const flatpakListCommand = (columns: string): string =>
    `command -v flatpak > /dev/null && flatpak list --app --columns=${columns} || true`;

export const ENABLED_UNITS_COMMAND =
    `${USER_ENV} systemctl --user list-unit-files --state=enabled --no-legend --no-pager ` +
    '2> /dev/null || true';

export function enableUnitCommand(unit: string): string {
    const name = shellQuote(unit);
    return (
        `${USER_ENV} systemctl --user is-enabled ${name} > /dev/null 2>&1 || ` +
        `${USER_ENV} systemctl --user enable ${name}`
    );
}

/** The option that names a Flatpak installation. */
export function flatpakInstallation(installation: string): string {
    if (installation === 'system' || installation === 'user') return `--${installation}`;
    return shellQuote(`--installation=${installation}`);
}

/**
 * The text a restore must be confirmed with: the device and the start of the
 * SHA-256 of the snapshot's manifest. Its dry run shows it, so a caller has
 * to read the plan of exactly this snapshot onto exactly this phone first.
 */
export const restoreConfirmation = (device: string, manifest: Uint8Array): string =>
    `RESTORE ${device} ${sha256Hex(manifest).slice(0, 12)}`;
