// What another program asks the app to show: `--guide DEVICE COMBO [REASON]`.

import { PHONE_MODELS, UsageError, _, findCombo, findProfile, fmt, profileFor } from '@phone-bench/core';
import type { Combo, DeviceProfile } from '@phone-bench/core';

export interface GuideRequest {
    readonly profile: DeviceProfile;
    readonly combo: Combo;
    readonly reason: string;
}

export function guideRequest(device: string, comboId: string, reason = ''): GuideRequest {
    const model = PHONE_MODELS.find(({ codename }) => codename.toLowerCase() === device.toLowerCase());
    const profile = findProfile(device) ?? (model && profileFor(model));
    if (profile === undefined) throw new UsageError(fmt(_('unknown device {device}'), { device }));
    const combo = findCombo(profile, comboId);
    if (combo === undefined) {
        throw new UsageError(
            fmt(_('{device} has no key combination {combo}; it has: {known}'), {
                device: profile.name,
                combo: comboId,
                known: profile.combos.map(({ id }) => id).join(', '),
            }),
        );
    }
    return { profile, combo, reason };
}

/** The request in the arguments, or undefined when the app just opens. */
export function requestFromArgs(args: readonly string[]): GuideRequest | undefined {
    if (args.length === 0) return undefined;
    const [flag, device, combo, reason, ...rest] = args;
    if (flag !== '--guide' || device === undefined || combo === undefined || rest.length > 0) {
        throw new UsageError(_('usage: phone-bench-app [--guide DEVICE COMBO [REASON]]'));
    }
    return guideRequest(device, combo, reason);
}
