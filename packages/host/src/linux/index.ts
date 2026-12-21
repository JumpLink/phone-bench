// The backup of a Debian-based Linux phone over SSH: snapshot, restore and
// the rekeying of the restored login keyring.

export { defaultLinuxDevicesFile, linuxDevice } from './devices.js';
export type { LinuxDevice } from './devices.js';
export { Phone } from './phone.js';
export type { Holder, PhoneOptions, Runner, Say } from './phone.js';
export { LINUX_WORKER, linuxParams, linuxWorker, runLinux, startLinuxJob } from './run.js';
export type { LinuxAction, LinuxParams, LinuxRecord, LinuxRequest, LinuxSeams } from './run.js';
export { restoreConfirmationOf } from './restore.js';
export type { RestoreRecord } from './restore.js';
