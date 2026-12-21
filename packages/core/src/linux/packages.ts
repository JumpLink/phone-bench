// The package list of a Debian-based phone.
//
// A restore can only reinstall what an apt source offers. So a snapshot splits
// the installed packages in two: those an apt source has, and those that only
// `/var/lib/dpkg/status` knows, which need a source of their own.

const DPKG_STATUS = '/var/lib/dpkg/status';

/** One installed package. */
export interface DebPackage {
    readonly name: string;
    readonly version: string;
    readonly arch: string;
}

/** What `apt-cache policy` says about one package. */
export interface AptPolicy {
    installed: string | null;
    candidate: string | null;
    /** The places that offer each version. */
    readonly sources: Map<string, string[]>;
}

/** The fully installed packages in `dpkg-query` output: name, version, arch and state, split by tabs. */
export function parseInstalled(text: string): DebPackage[] {
    const packages: DebPackage[] = [];
    for (const line of text.split('\n')) {
        const fields = line.split('\t');
        const [name, version, arch, state] = fields;
        if (fields.length !== 4 || !state?.startsWith('ii')) continue;
        packages.push({ name: name as string, version: version as string, arch: arch as string });
    }
    return packages;
}

/** Reads `apt-cache policy` output. */
export function parsePolicy(text: string): Map<string, AptPolicy> {
    const packages = new Map<string, AptPolicy>();
    let current: AptPolicy | undefined;
    let offers: string[] | undefined;
    const field = (line: string): string | null => {
        const value = line.slice(line.indexOf(':') + 1).trim();
        return value === '(none)' ? null : value;
    };
    for (const line of text.split('\n')) {
        if (/^\S.*:$/.test(line)) {
            current = { installed: null, candidate: null, sources: new Map() };
            packages.set(line.slice(0, -1), current);
            offers = undefined;
            continue;
        }
        if (current === undefined) continue;
        const stripped = line.trim();
        if (stripped.startsWith('Installed:')) {
            current.installed = field(stripped);
        } else if (stripped.startsWith('Candidate:')) {
            current.candidate = field(stripped);
        } else {
            // apt adds "(phased 10%)" to a version it rolls out slowly. Missing that line would
            // credit its sources to the version above it.
            const version = /^ (?:\*\*\*| {3}) (\S+) \d+(?: \(phased \d+%\))?$/.exec(line)?.[1];
            const source = /^\s{8,}\d+ (\S+)/.exec(line)?.[1];
            if (version !== undefined) {
                offers = [];
                current.sources.set(version, offers);
            } else if (source !== undefined) {
                offers?.push(source);
            }
        }
    }
    return packages;
}

/** Splits the packages: `outside` holds those whose installed version only the dpkg status offers. */
export function splitPackages(
    installed: readonly DebPackage[],
    policy: ReadonlyMap<string, AptPolicy>,
): { apt: DebPackage[]; outside: DebPackage[] } {
    const apt: DebPackage[] = [];
    const outside: DebPackage[] = [];
    for (const pkg of installed) {
        const sources = policy.get(pkg.name)?.sources.get(pkg.version) ?? [];
        (sources.every((source) => source === DPKG_STATUS) ? outside : apt).push(pkg);
    }
    return { apt, outside };
}
