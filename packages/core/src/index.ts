// @phone-bench/core — the device protocols.
//
// WHAT IS IN HERE. The pure protocol code: the Apple DFU identity, the
// bootrom exploits (SHAtter and limera1n), the boot chain that leads from a
// plain SecureROM DFU device to the openiBoot console, and the openiBoot
// console protocol itself.
//
// WHAT IS NOT. Everything that touches the machine the bench runs on: the
// USB enumeration, the file system, the network. Those live in
// @phone-bench/host, and the boundary is the seam that this package's
// modules take as a parameter — a `DfuDevice` for the DFU protocols, an
// `OibDevice` for the console.
//
// WHY THE SEAM. The protocols here are the part that must be byte-exact:
// the exploits depend on the exact order of the requests and their exact
// timeouts. A test can only assert that against a mock, and a mock can only
// be built if the protocol code does not reach for the hardware itself.
// That is why this package has no `gi://` and no `node:` import: it is
// WebUSB and web APIs only, and it runs in a browser as well as in GJS.

export { BenchError, LeaseBusy, UsageError } from './errors.js';
export { crc32 } from './crc32.js';
export { _, _n, fmt, inEnglish, setCoreTranslator } from './i18n.js';
export type { CoreTranslator } from './i18n.js';

export {
    APPLE_VENDOR_ID,
    ANY_PWNED_MARK,
    AppleDfuError,
    BOOTROMS,
    CHAIN_PAYLOADS,
    CHUNK_SIZE,
    CHECKM8_CPIDS,
    DEFAULT_TIMEOUT_MS,
    DFU,
    DFU_DOWNLOAD_IDLE,
    DFU_INTERFACE,
    DFU_PRODUCT_ID,
    IBBOOT_BREQUEST,
    IBBOOT_COMMAND,
    IBBOOT_OPEN_UPLOAD,
    IBSS_DFU,
    IPHONE4_BOOTROM,
    IPHONE4_CPID,
    LONG_TIMEOUT_MS,
    LIMERA1N_SHELLCODE,
    MODELS,
    OPENIBOOT,
    OPENIBOOT_ADDRESS,
    OPENIBOOT_JUMP,
    OPENIBOOT_PRODUCT_ID,
    OPENIBOOT_VENDOR_ID,
    PWNED_MARK,
    RECOVERY_BULK_ENDPOINT,
    RECOVERY_PRODUCT_ID,
    SHATTER_ADDRESS,
    SHATTER_SHELLCODE,
    SHATTER_UPLOAD,
    SHELLCODE_ADDRESS,
    HEAP_BLOCKS,
    PLACEHOLDER_BASE,
    SOC_NAMES,
    SYRINGE_LIMERA1N,
    SYRINGE_PAYLOADS,
    SYRINGE_RECONNECT_MS,
    buildPayload,
    buildShatterPayload,
    exploitFor,
    findBootrom,
    parseDfuSerial,
    pwnedExploit,
    sha256Hex,
    verifyShellcode,
} from './apple-dfu.js';
export type { Bootrom, DfuIdentity, PayloadKind, Pin } from './apple-dfu.js';

export { DfuConnection } from './dfu-connection.js';
export type { DfuDevice } from './dfu-connection.js';

export { PWNED_MARKS, runLimera1nPwn } from './apple-pwn.js';
export type { PwnHost, PwnStep } from './apple-pwn.js';

export { runShatter } from './shatter.js';
export type { ShatterHost, ShatterStep, ShatterTarget } from './shatter.js';

export {
    AppleDeviceError,
    MAX_WAIT_SECONDS,
    POLL_SECONDS,
    appleDeviceId,
    appleDeviceState,
    appleDeviceUsbId,
    appleDeviceUsbfsPath,
    bootromOf,
    deviceRecord,
    modeLabel,
    round3,
    selectDfu,
    statusRecord,
    waitForDfu,
    watch,
} from './apple-devices.js';
export type {
    AppleDevice,
    AppleDeviceRecord,
    AppleState,
    DfuWait,
    LockdownDetails,
    RecordHooks,
    WaitHooks,
    WatchHooks,
    WatchResult,
    WatchTarget,
} from './apple-devices.js';

export {
    LINUX_FB_DIR,
    LINUX_KEYS,
    LINUX_KEY_DEVICE,
    LINUX_SCANOUT_QUERY,
    LINUX_SCREENSHOT_COMMAND,
    LINUX_SHELL_MAX_OUTPUT,
    LINUX_SHELL_PORT,
    bgrxRows,
    bootIdentity,
    formatSeconds3,
    inputEventEscape,
    linuxKeyCommand,
    parseFramebufferGeometry,
    parseShellSession,
    scanoutSource,
    screenshotPlan,
} from './apple-linux.js';
export type { FramebufferGeometry, ScanoutRegion, ScreenshotSource } from './apple-linux.js';

export {
    CameraError,
    V4L2_PIX_FMT_RGB24,
    V4L2_PIX_FMT_YUYV,
    fourcc,
    parseCameraSize,
    rgb24Rows,
    yuyvRows,
} from './webcam.js';

export {
    BOOT_STAGES,
    buildSyringeChunks,
    runBootChain,
    runLimera1nStage,
    syringeLimera1n,
} from './boot-chain.js';
export type { BootHost, BootImages, BootStage, BootStep, BootTarget } from './boot-chain.js';

export {
    buildOibEntryStub,
    OIB_CHUNK_SIZE,
    OIB_COMMAND_TIMEOUT_MS,
    OIB_DTB_ADDRESS,
    OIB_KEXEC_STUB,
    OIB_PRODUCT_ID,
    OIB_RECV_ENDPOINT,
    OIB_SEND_ENDPOINT,
    OIB_STUB_ADDRESS,
    OIB_VENDOR_ID,
    OIB_ZIMAGE_ADDRESS,
    OibConsole,
} from './oib-console.js';
export type { OibConsoleHost, OibDevice, OibFile, OibUpload } from './oib-console.js';

// The Xiaomi protocol: the cipher, the signed wire format, the cookie jar
// and the meaning of an unlock answer. Pure, like the rest of this
// package; the account and the fastboot link live in @phone-bench/host.
export * from './xiaomi/index.js';

// The links to a running Switch: protocols and pure logic, without a socket or a file.
export * from './switch-link/index.js';

// The HTC One M7 and the backup of Debian-based Linux phones: the pure halves.
export * from './m7/index.js';
export * from './linux/index.js';
export { shellQuote } from './shell.js';

// The Switch RCM protocols: the RCM payload envelope and the SD card layout.
// The host runs them against USB and UDisks.
export * from './switch/index.js';

// The devices, their keys and their USB modes, for the app and the tools.
export * from './guide/index.js';

// The systems a phone can get: the providers, the install plan, the report.
export * from './systems/index.js';

// What a port to a new phone needs: drivers, firmware and the hardware of the phone.
export * from './porting/index.js';
export {
    installQuestion,
    packageQuestion,
    androidUpdateQuestion,
    sharedFoldersQuestion,
    partitionQuestion,
    wayBackTexts,
    questionText,
    tryQuestion,
    unlockQuestion,
} from './questions.js';
export type { Question } from './questions.js';
