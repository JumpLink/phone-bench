// The Xiaomi side of the host: the account conversation, the fastboot link,
// the keyring, the private files and the flows that tie them together.
//
// It is GJS only: it needs a subprocess (fastboot, secret-tool) and libsoup.
// The pure half (cipher, signatures, answer classification) is in
// @phone-bench/core.

export {
    CODE_NEED_CAPTCHA,
    CaptchaRequired,
    PassportApi,
    PassportCaptcha,
    PassportError,
    PassportIdentity,
    SAFE,
    SecondStepRequired,
    UnlockApi,
    Verification,
    accountRegion,
    deletePending,
    identityVerification,
    loadPending,
    openService,
    passwordLogin,
    randomText,
    savePending,
} from './account.js';
export type { Channel, HttpFactory, ServiceSession, XiaomiSession } from './account.js';

export { Http, XiaomiHttpError } from './http.js';
export type { HttpLike, RequestOptions } from './http.js';

export {
    DEFAULT_PRODUCT,
    LEASE_ID,
    XiaomiDeviceError,
    fastbootSerials,
    findDevice,
    getvar,
    lines,
    readDeviceToken,
    realFastboot,
    stageAndUnlock,
    status as phoneStatus,
    truthy,
    value,
} from './fastboot.js';
export type { Fastboot, XiaomiStatus } from './fastboot.js';

export { KEYRING_SERVICE, keyringClear, keyringCredentials, keyringStore, realSecretTool } from './keyring.js';
export type { SecretTool } from './keyring.js';

export { deviceLease } from './lease.js';
export type { Lease } from './lease.js';

export {
    PENDING_TTL,
    bindPendingPath,
    captchaPath,
    deleteBindPending,
    deleteSession,
    loadBindPending,
    loadSession,
    pendingPath,
    removeFile,
    saveBindPending,
    saveCaptcha,
    saveSession,
    sessionPath,
    writePrivate,
} from './session.js';
export type { BindPending, StoredSession } from './session.js';

export { isInteractive, readLine, readSecret } from './terminal.js';
export { programPath, runProgram } from './program.js';
export type { ProgramOptions, ProgramResult } from './program.js';

export {
    ENV_PASSWORD,
    ENV_USER,
    bindPhoneSend,
    bindPhoneVerify,
    credentials,
    credentialsAvailable,
    defaultContext,
    loginSendCode,
    loginStore,
    loginVerify,
    logout,
    obtainService,
    resolveZone,
    status,
    unlock,
    unlockCheck,
    verifyAtTerminal,
} from './device.js';
export type { DeviceContext, UnlockApiLike, UnlockCheckOptions, UnlockCheckRecord, UnlockOptions } from './device.js';
