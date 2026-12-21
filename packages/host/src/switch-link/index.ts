// The links to a running Switch: over USB to Sphaira and hekate, over TCP to
// sys-botbase and Sphaira's bench channel.

export { SwitchRemote, switchInput, switchRemoteStatus, switchScreenshot } from './remote.js';
export type { RemoteOptions, RemoteStatus, ScreenRecord } from './remote.js';
export {
    BenchChannel,
    benchChannelStatus,
    benchExport,
    benchInstall,
    benchMtp,
    benchReboot,
    benchTitles,
} from './bench-channel.js';
export type { BenchOptions, JobControl, TitleList } from './bench-channel.js';
export { createBenchKey } from './bench-key.js';
export { readNyxStatus, sendNyxCommand } from './switch-usb.js';
export { USB_JOB_WORKER, runUsbJob, startUsbJob, usbJobStatus } from './usb-job.js';
export type { UsbJobArguments, UsbJobOptions } from './usb-job.js';
