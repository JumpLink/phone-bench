// The Xiaomi protocol code: the cipher, the signed wire format, the cookie
// jar and the meaning of an unlock answer.
//
// It is pure: no file, no network, no phone. The host layer runs it.

export { XiaomiError } from './errors.js';
export { base64Decode, base64Encode } from './base64.js';
export { concatBytes, fromUtf8, hex, hmacSha1, md5, sha1, utf8 } from './digest.js';
export { XIAOMI_IV, aesCbcDecrypt, aesCbcEncrypt } from './aes.js';
export {
    ACCOUNT,
    CLIENT_VERSION,
    CODE_BAD_CREDENTIALS,
    CODE_CAPTCHA,
    CODE_TOO_MANY_TICKETS,
    CODE_WAITING,
    CODE_WRONG_TICKET,
    EUROPE,
    PASSPORT_SID,
    SID,
    SIGN_KEY,
    START_PREFIX,
    USER_AGENT,
    ZONES,
    absoluteAccountUrl,
    decodePassport,
    decodeResponse,
    encryptValue,
    lenientJson,
    onAccountHost,
    pythonJson,
    signPassport,
    signRequest,
    startJson,
    urlPath,
    zoneForRegion,
} from './wire.js';
export type { Zone } from './wire.js';
export {
    CODE_PATTERN,
    PHONE_PATTERN,
    confirmationPhrase,
    description,
    hint,
    interpret,
    maskPhone,
    phoneForServer,
} from './answers.js';
export type { UnlockResult, UnlockState } from './answers.js';
export { CookieJar } from './cookies.js';
export type { Cookie } from './cookies.js';
export { encodeParams, queryParams, quotePlus, resolveUrl, urlHost, withParams } from './urls.js';
