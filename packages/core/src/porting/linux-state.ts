// What a phone that runs Linux says about itself beside its chips: what waits, what failed, what is there.
//
// `undefined` is "the phone did not say", an empty list is "nothing". The two must never be mixed up.

export interface LinuxDevice {
    /** The place in the device tree. */
    readonly node: string;
    readonly name: string;
    readonly driver?: string;
    readonly compatible: string;
}

export interface LinuxState {
    /** Devices whose driver waits for another one. Only root may read them. */
    readonly deferred?: readonly { readonly device: string; readonly reason: string }[];
    readonly remotes?: readonly {
        readonly name: string;
        readonly state: string;
        readonly firmware: string;
    }[];
    /** Files a driver asked for and did not get, out of the kernel's log. */
    readonly firmware?: readonly { readonly file: string; readonly error: string }[];
    /** The log begins later than the kernel: an early failure is not in it. */
    readonly logIsCut: boolean;
    readonly platform: readonly LinuxDevice[];
    /** Those of them without a driver. */
    readonly idle: readonly LinuxDevice[];
    readonly connectors: readonly { readonly name: string; readonly status: string }[];
    readonly videos: readonly string[];
    readonly iio: readonly string[];
}

type Facts = ReadonlyMap<string, string>;

export const isLinux = (facts: Facts): boolean => facts.has('os-release.txt') || facts.has('tree-nodes.txt');

const safe = (text: string): string => text.trim().replace(/\p{Cc}/gu, '?');
const rows = (facts: Facts, file: string): string[] =>
    (facts.get(file) ?? '').split(/\r?\n/).filter((line) => line.trim() !== '' && !line.startsWith('#'));

const FIRMWARE =
    /(?:Direct firmware load for|firmware: failed to load) (\S+)(?: failed with error (-?\d+)| \((-?\d+)\))?/;
const REASONS: Readonly<Record<string, string>> = {
    '-2': 'no such file',
    '-22': 'not valid',
    '-12': 'no memory',
};

function failedFirmware(log: string): NonNullable<LinuxState['firmware']> {
    const found = new Map<string, string>();
    for (const line of log.split('\n')) {
        const [, file, first, second] = FIRMWARE.exec(line) ?? [];
        if (file === undefined) continue;
        const code = first ?? second ?? '';
        found.set(safe(file), REASONS[code] ?? (code === '' ? 'failed' : `error ${code}`));
    }
    return [...found].map(([file, error]) => ({ file, error }));
}

export function describeLinux(facts: Facts): LinuxState {
    const log = facts.get('kernel-log.txt');
    const platform = rows(facts, 'platform-devices.txt').map((line): LinuxDevice => {
        const [path = '', driver = '', compatible = '', node = ''] = line.split('|');
        return {
            node: node.trim().replace(/^\/sys\/firmware\/devicetree\/base/, ''),
            name: safe(path.slice(path.lastIndexOf('/') + 1)),
            ...(driver !== '' && { driver: safe(driver) }),
            compatible: safe(compatible),
        };
    });
    const connectors: { name: string; status: string }[] = [];
    let connector: string | undefined;
    for (const line of rows(facts, 'display.txt')) {
        const path = /^== .*\/card\d+-(.+)$/.exec(line)?.[1];
        // The status is the first line after the name; the modes follow.
        if (path === undefined && connector !== undefined) {
            connectors.push({ name: safe(connector), status: safe(line) });
        }
        connector = path;
    }
    return {
        ...(facts.has('deferred.txt') && {
            deferred: rows(facts, 'deferred.txt').map((line) => {
                const [device = '', ...reason] = line.split('\t');
                return { device: safe(device), reason: safe(reason.join(' ')) || '-' };
            }),
        }),
        ...(facts.has('remoteproc.txt') && {
            remotes: rows(facts, 'remoteproc.txt').map((line) => {
                const [name = '', state = '', firmware = ''] = line.split('|').map(safe);
                return { name, state, firmware };
            }),
        }),
        ...(log !== undefined && { firmware: failedFirmware(log) }),
        logIsCut: log !== undefined && !/Linux version |Booting Linux/.test(log),
        platform,
        idle: platform.filter(({ driver }) => driver === undefined),
        connectors,
        videos: rows(facts, 'video.txt').map((line) => safe(line.slice(line.indexOf('|') + 1))),
        iio: rows(facts, 'iio.txt').map(safe),
    };
}
