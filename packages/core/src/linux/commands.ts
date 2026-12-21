// The command lines that run on the phone.
//
// They are those of the Python prototype, byte for byte: the archives a
// snapshot holds depend on every tar flag. linux.spec.ts pins them.

import { shellQuote } from '../shell.js';

const SSH_OPTIONS = [
    'BatchMode=yes',
    'StrictHostKeyChecking=no',
    'UserKnownHostsFile=/dev/null',
    'LogLevel=ERROR',
    'ConnectTimeout=10',
    'ServerAliveInterval=15',
    'ServerAliveCountMax=8',
].flatMap((option) => ['-o', option]);

const HOST = /^[A-Za-z0-9_][A-Za-z0-9._@:-]*$/;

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

export const sshArgv = (host: string, command: string): string[] => ['ssh', ...SSH_OPTIONS, host, command];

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
