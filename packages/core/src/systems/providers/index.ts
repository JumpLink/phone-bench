// Every system, one file each, and the phones they name.

import type { SystemProvider } from '../provider.js';
import type { PhoneModel } from '../types.js';

export const PROVIDERS: readonly SystemProvider[] = [];

/** Every phone a provider names, merged by codename. */
export const PHONE_MODELS: readonly PhoneModel[] = [];
