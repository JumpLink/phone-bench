// The backup of a Debian-based Linux phone: what is read, how it is judged,
// and the exact command lines. The SSH side is in @phone-bench/host.

export { BackupError, NotFound } from './errors.js';
export {
    ENABLED_UNITS_COMMAND,
    HOME_EXCLUDES,
    HOST_KEYS_COMMAND,
    INSTALLED_COMMAND,
    KEYRING_RESTORED,
    POLICY_COMMAND,
    PROBE_COMMAND,
    SYSTEM_TAR_SCRIPT,
    USER_ENV,
    enableUnitCommand,
    flatpakInstallation,
    flatpakListCommand,
    forgetHost,
    homeSizeCommand,
    homeTarCommand,
    homeUntarCommand,
    hostKeyAlias,
    hostKeyFingerprints,
    inhibitCommand,
    isFingerprint,
    isHostKeyRefusal,
    isSshHost,
    knownHostsLines,
    restoreConfirmation,
    sshArgv,
    sudoCommand,
} from './commands.js';
export type { HostKey, SshTarget } from './commands.js';
export { compareCounts, parseCounts } from './counts.js';
export type { CountRow, Counts } from './counts.js';
export { parseInstalled, parsePolicy, splitPackages } from './packages.js';
export type { AptPolicy, DebPackage } from './packages.js';
export { COUNTS_SCRIPT, KEYRING_SCRIPT, RESTORE_SYSTEM_SCRIPT } from './scripts.js';
export {
    KNOWN_SOURCES,
    downloadDeb,
    mergeSources,
    publishedSha256,
    sourceOf,
    sourceUrls,
} from './sources.js';
export type { DownloadedDeb, FetchBytes, PackageSource, PackageSources } from './sources.js';
