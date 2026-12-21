// The links to a running Switch: Sphaira's USB install and export, its bench
// channel, sys-botbase, and hekate's bench control channel.

export {
    BenchChannelError,
    BenchControlError,
    BenchReplyError,
    SphairaError,
    SphairaTimeout,
    SwitchRemoteError,
} from './errors.js';
export { crc32c } from './crc32c.js';
export { SPHAIRA_INTERFACE, SPHAIRA_PRODUCT_ID, SPHAIRA_VENDOR_ID } from './sphaira-packet.js';
export type { SphairaLink, SphairaProgress } from './sphaira-packet.js';
export { SphairaUsbLink } from './sphaira-usb-link.js';
export type { BulkDevice, BulkEndpoints, UsbLinkOptions } from './sphaira-usb-link.js';
export { INSTALLABLE, serveInstall } from './sphaira-install.js';
export type { InstallReport, OfferedFile, OpenFile } from './sphaira-install.js';
export { TitleLibrary, exportSegments, serveExport } from './sphaira-export.js';
export type { ExportReport, ExportSink, IncomingFile } from './sphaira-export.js';
export {
    NYX_ACTIONS,
    NYX_ENDPOINT,
    NYX_INTERFACE,
    NYX_PRODUCT_ID,
    NYX_REPLY_SIZE,
    NYX_VENDOR_ID,
    nyxActionLine,
    nyxCommand,
    nyxReplyLines,
    nyxStatus,
} from './bench-control.js';
export type { NyxStatus, NyxTransport } from './bench-control.js';
export {
    BENCH_PORT,
    CONSOLE_KEY_PATH,
    EXPORT_WHAT,
    benchMac,
    benchRequestLine,
    greetingNonce,
    parseBenchKey,
    parseBenchReply,
} from './bench-channel.js';
export { BOTBASE_PORT, inputSteps, requireAllowedLine } from './botbase.js';
export type { InputStep } from './botbase.js';
export { SCREEN_LIMIT, decodeScreen, jpegSize } from './screen.js';
