// @phone-bench/cli — the command line of the bench.
//
// WHAT IS IN HERE. The reading of the command line (and the gate that
// comes with it), the reports the commands print, and the decisions the
// commands make about a device.
//
// WHAT IS NOT. The protocols: they live in @phone-bench/core. The
// machine: it lives in @phone-bench/host.

export {
    COMMANDS,
    EXIT,
    STAGES,
    UsageError,
    XIAOMI_COMMANDS,
    flagValue,
    parseOptions,
} from './options.js';
export type { Command, Options, XiaomiCommand, XiaomiOptions } from './options.js';

export { runXiaomi } from './xiaomi.js';

export {
    CommandError,
    bootPlan,
    describeDevice,
    exploitForDevice,
    isAppleDfu,
    kexecPlan,
    limera1nPlan,
    readIdentity,
    shatterPlan,
    usbId,
} from './commands.js';
export type { DeviceIdentity } from './commands.js';

export {
    deviceJson,
    formatDevice,
    formatFetches,
    formatPlan,
    formatSteps,
} from './report.js';
export type { DeviceReport, StepReport } from './report.js';
