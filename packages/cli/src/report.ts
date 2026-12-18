// What the bench reports.
//
// WHY THIS IS ITS OWN MODULE. The commands decide what happens; this
// module decides how it is said. The two are apart because the wording is
// what a person reads first: a run that was refused has to LOOK refused,
// and a run that only printed a plan has to look like a plan.
//
// THE THREE SHAPES. A run prints one of three things:
//
//   - the status of a device (the identity, what it is and what it can do),
//   - the plan of a run that was refused or that was asked to only print,
//   - the record of a run that happened.
//
// The status is the only one that is also available as JSON: a machine
// reads the device, not the steps of a boot chain.

/** The identity of a device, as the bench reports it. */
export interface DeviceReport {
    /** The USB id, e.g. `05ac:1227`. */
    readonly usbId: string;
    /** The DFU serial, as the device gives it. */
    readonly serial: string;
    /** The chip id, e.g. `8930`. */
    readonly cpid: string;
    /** The name of the SoC, when the chip id is known. */
    readonly soc?: string;
    /** The ECID of the device. */
    readonly ecid?: string;
    /** The SecureROM build, when the device is in SecureROM DFU mode. */
    readonly bootrom?: string;
    /** The build tag, e.g. `iBoot-574.4`. */
    readonly build?: string;
    /** The exploit the device reports, when it reports one. */
    readonly pwned?: string;
    /** The exploits that are possible for this chip. */
    readonly exploits: readonly string[];
    /** Whether the device is in SecureROM DFU mode. */
    readonly secureRom: boolean;
}

/** One step of a run, as the bench reports it. */
export interface StepReport {
    /** What the step was. */
    readonly step: string;
    /** How it ended. */
    readonly result: string;
}

/**
 * Formats a device for the terminal.
 *
 * The lines are the facts a person wants to know before touching the
 * device: what it is, which exploit fits it, and whether it is already
 * pwned.
 */
export function formatDevice(device: DeviceReport): string {
    const lines: string[] = [];
    lines.push(`device    ${device.usbId}`);
    lines.push(`chip      CPID:${device.cpid}${device.soc ? ` (${device.soc})` : ''}`);
    if (device.ecid !== undefined) lines.push(`ecid      ${device.ecid}`);
    if (device.bootrom !== undefined) lines.push(`bootrom   ${device.bootrom}`);
    if (device.build !== undefined) lines.push(`build     ${device.build}`);
    if (device.pwned !== undefined) {
        lines.push(`pwned     ${device.pwned}`);
    } else {
        lines.push('pwned     no');
    }
    lines.push(
        `exploits  ${device.exploits.length > 0 ? device.exploits.join(', ') : 'none'}`,
    );
    lines.push(
        `mode      ${device.secureRom ? 'SecureROM DFU' : 'not SecureROM DFU'}`,
    );
    return lines.join('\n');
}

/**
 * Formats the device as JSON.
 *
 * The JSON is the machine's view of a device: it carries the same facts,
 * keyed instead of lined up.
 */
export function deviceJson(device: DeviceReport): string {
    return JSON.stringify(device, null, 2);
}

/**
 * Formats the plan of a run.
 *
 * The plan says what WOULD happen. It is printed for a dry run and for a
 * run that was refused, so the refusal is not a bare "no".
 */
export function formatPlan(lines: readonly string[]): string {
    return ['plan', ...lines.map((line) => `  ${line}`)].join('\n');
}

/**
 * Formats the record of a run that happened.
 *
 * The steps are the ones the sequence recorded, in the order they ran.
 */
export function formatSteps(steps: readonly StepReport[]): string {
    if (steps.length === 0) return 'no steps';
    return steps.map((step) => `${step.step}\t${step.result}`).join('\n');
}

/**
 * Formats the record of a fetch.
 *
 * Every payload is one line: what it is, whether it was already there or
 * had to be downloaded, and where it is.
 */
export function formatFetches(
    records: readonly { readonly name: string; readonly path: string; readonly action: string }[],
): string {
    return records
        .map((record) => `${record.action.padEnd(10)}\t${record.name}\t${record.path}`)
        .join('\n');
}
