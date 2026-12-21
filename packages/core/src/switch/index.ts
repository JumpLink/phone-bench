// The Switch protocols: RCM payload injection and the SD card layout.
//
// Pure, like the rest of this package: no USB, no socket, no file. The host
// layer runs them against the real connections. (The sys-botbase remote
// control vocabulary belongs to the Switch-link slice.)

export * from './rcm.js';
export * from './sd.js';
