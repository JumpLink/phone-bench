// The Switch protocols: RCM payload injection, the SD card layout and the
// sys-botbase remote control vocabulary.
//
// Pure, like the rest of this package: no USB, no socket, no file. The host
// layer runs them against the real connections.

export * from './rcm.js';
export * from './sd.js';
export * from './remote.js';
