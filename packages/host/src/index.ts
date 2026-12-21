// @phone-bench/host — the machine side of the bench.
//
// WHAT IS IN HERE. Everything that touches the machine the bench runs on:
// the USB enumeration, the file system, the network, the payload library.
//
// WHAT IS NOT. The protocols. They live in @phone-bench/core and take a
// device as a parameter — that is the seam that lets the protocols be
// tested against a mock, and it is why the core package has no `gi://` and
// no `node:` import.
//
// THE LIBRARY. The payloads are kept in the XDG data directory, under
// `phone-bench/apple`. Every payload lives in a directory that is named
// after its SHA-256, and every payload is checked against its pin when it
// is read and when it is written.

export {
    APPLE_LIBRARY,
    LIBRARY_NAME,
    libraryRoot,
    payloadPaths,
    payloadTarget,
    stagingPath,
} from './library.js';
export type { PayloadKind } from './library.js';

export { HttpError, MAX_BODY_BYTES, REQUEST_TIMEOUT_MS, httpGet, httpRange, httpSize } from './http.js';
export type { HttpResponse } from './http.js';

export {
    IBSS_DFU_MEMBER,
    IPWNDFU_COMMIT,
    IPSW_N90_URL,
    OPENIBOOT_SOURCE,
    SHELLCODE_SOURCES,
    SYRINGE_COMMIT,
    SYRINGE_SOURCES,
    ipwndfuUrl,
    parseCArray,
    syringeUrl,
} from './sources.js';
export type { FetchSource } from './sources.js';

export { ArchiveError, crc32, zipMember } from './zip.js';
export type { RangeReader } from './zip.js';

export { TarError, tarMember } from './tar.js';

export { GzipError, gzippedTarMember } from './gzip.js';

export { PayloadError, candidatePaths, existingPath, fileExists, readPinned, writePinned } from './files.js';

export {
    FetchError,
    fetchBootImages,
    fetchIbssDfu,
    fetchOpeniboot,
    fetchShellcode,
    fetchSyringe,
    fetchSyringeLimera1n,
} from './fetch.js';
export type { FetchRecord } from './fetch.js';

export {
    SYRINGE_LIMITERA1N_SOURCE,
    SYRINGE_REPOSITORY,
    SyringeBuildError,
    TOOLCHAIN_HINT,
    assembleFromCheckout,
    assembleLimera1nPayload,
    hasAllPrograms,
    hasSyringeToolchain,
} from './syringe.js';
export type { SyringeBuild } from './syringe.js';

export { findAppleDevice, findOibConsole, isOpenable, waitForDevice } from './usb.js';
export type { UsbNamespace } from './usb.js';

// The Xiaomi side: the account login, the unlock server, fastboot, the
// keyring and the private files. GJS only, like the rest of this package.
export * from './xiaomi/index.js';

// The HTC One M7 on its USB console, and the backup of Linux phones over SSH.
export * from './m7/index.js';
export * from './linux/index.js';

export { fastbootSerials, getvar, lines, realFastboot, value } from './fastboot.js';
export type { Fastboot } from './fastboot.js';
export { deviceLease, leaseHolder, withLease } from './lease.js';
export type { Lease } from './lease.js';
export { holdProgram, programPath, runProgram } from './program.js';
export type { HeldProgram, ProgramOptions, ProgramResult } from './program.js';
export { isInteractive, readLine, readSecret } from './terminal.js';
export { cacheDir, configDir, dataDir, readPrivate, removeFile, writePrivate } from './private-files.js';
export { finishJob, jobStatus, pidAlive, readJob, runningJobs, sdJobsRoot, startJob } from './jobs.js';
export type { JobRecord, JobSpec, JobStatus } from './jobs.js';
export { findUsbDevice, listUsb } from './sysfs-usb.js';
export type { BusDevice } from './sysfs-usb.js';

export * from './switch-link/index.js';
