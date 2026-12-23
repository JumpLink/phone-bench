// The Switch protocols: RCM payload injection, the SD card layout and the
// error-code explanations.
//
// Pure, like the rest of this package: no USB, no socket, no file. The host
// layer runs them against the real connections. (The sys-botbase remote
// control vocabulary belongs to the Switch-link slice.)

export * from './diagnosis.js';
export * from './rcm.js';
export * from './sd.js';
