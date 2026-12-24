// The install LineageOS and /e/OS share: their recovery goes on with fastboot, the system with sideload.
//
// Source of the steps: github.com/LineageOS/lineage_wiki, _includes/templates/
// recovery_install_fastboot_generic.md, device_specific/before_recovery_install_boot_stack.md,
// device_install.md and snippets/recovery_reboot.md. doc.e.foundation has the same steps.

import { _, fmt } from '../../i18n.js';
import type { InstallStep, Partition, PhoneFacts, PhoneModel, Release } from '../types.js';

/**
 * From the bootloader into the recovery: a command, the bootloader's menu, or keys on a phone that is
 * off. `again`: release the power key at the logo and press it again. `splash`: release it at the logo.
 */
export type RecoveryEntry =
    | 'command'
    | 'menu'
    | 'hold-up'
    | 'hold-down'
    | 'again-up'
    | 'again-down'
    | 'splash-up';

export interface RecoveryRecipe {
    /** Where the recovery lives; phones without a partition for it keep it in `boot`. */
    readonly recovery: Partition;
    /** Flashed before the recovery, in this order. */
    readonly before?: readonly Partition[];
    readonly enter: RecoveryEntry;
    /** The Android version of the maker's firmware the system needs, e.g. `11` or `7.0`. */
    readonly android?: string;
    /** The LineageOS package brings modem and bootloader firmware and writes it itself. */
    readonly shipsFirmware?: true;
}

/**
 * Why a phone is only guided. `tool`: not installed with fastboot. `slots`: its guide copies the
 * bootloader and modem from one slot to the other first. `special`: its guide has steps the bench does not know.
 */
export type ManualReason = 'tool' | 'slots' | 'special';

export interface RecoveryPhone extends PhoneModel {
    readonly recipe?: RecoveryRecipe;
    readonly manual?: ManualReason;
}

export function manualNote(reason: ManualReason): string {
    switch (reason) {
        case 'tool':
            return _('This phone is not installed with fastboot. The guide of the project shows the way.');
        case 'slots':
            return _(
                'The guide of this phone first copies its bootloader and modem firmware to the other half of the storage. The bench leaves that to the guide.',
            );
        case 'special':
            return _('This phone needs steps of its own. Follow the guide of the project.');
    }
}

/** The role of an extra partition is its name; the recovery and the package have fixed ones. */
export const imageRoles = (recipe: RecoveryRecipe): readonly Partition[] => recipe.before ?? [];

const HOLD = {
    'hold-up': () =>
        _('Turn the phone off. Hold Volume Up and Power until the logo appears, then wait for the recovery.'),
    'hold-down': () =>
        _(
            'Turn the phone off. Hold Volume Down and Power until the logo appears, then wait for the recovery.',
        ),
    'again-up': () =>
        _(
            'Turn the phone off. Hold Volume Up and Power until the logo appears. Release Power for a second, then hold it again until the recovery appears.',
        ),
    'again-down': () =>
        _(
            'Turn the phone off. Hold Volume Down and Power until the logo appears. Release Power for a second, then hold it again until the recovery appears.',
        ),
    'splash-up': () =>
        _(
            'Turn the phone off. Hold Volume Up and Power until the logo appears. Release Power and keep holding Volume Up until the recovery appears.',
        ),
    menu: () =>
        _('Select the recovery in the menu of the bootloader with the volume keys and confirm with Power.'),
} as const;

function enterRecovery(entry: RecoveryEntry): InstallStep {
    if (entry === 'command') return { kind: 'reboot', to: 'recovery' };
    const text = HOLD[entry];
    return {
        kind: 'person',
        text: () => `${text()} ${_('Do not start the old system: it would replace the new recovery.')}`,
    };
}

export function recoverySteps(recipe: RecoveryRecipe, system: string): readonly InstallStep[] {
    const { android, recovery, enter } = recipe;
    const before = imageRoles(recipe);
    return [
        // A wrong firmware can damage the phone, and the bootloader does not name the version.
        ...(android === undefined
            ? []
            : [
                  {
                      kind: 'person' as const,
                      text: () =>
                          fmt(
                              _(
                                  "{system} needs the maker's own Android {version} as the last firmware on this phone. Check it, and stop here if it is another version or you do not know.",
                              ),
                              { system, version: android },
                          ),
                  },
              ]),
        ...before.map((partition): InstallStep => ({ kind: 'flash', partition, file: partition })),
        ...(before.length === 0 ? [] : [{ kind: 'reboot' as const, to: 'bootloader' as const }]),
        { kind: 'flash', partition: recovery, file: 'recovery-image' },
        enterRecovery(enter),
        {
            kind: 'person',
            text: () =>
                _(
                    'In the recovery select "Factory reset", then "Format data / factory reset" and confirm. Go back and select "Apply update", then "Apply from ADB".',
                ),
            until: 'sideload',
        },
        { kind: 'sideload', file: 'package' },
        {
            kind: 'person',
            text: () =>
                _(
                    'When the recovery reports success, go back to its main menu and select "Reboot system now". If it asks to restart into the recovery first, select No. The first start can take 15 minutes.',
                ),
        },
    ];
}

/** `sure`: the project says so of its own package, not only of the one it is built from. */
export function packageWarnings(recipe: RecoveryRecipe | undefined, sure: boolean): readonly string[] {
    if (recipe?.shipsFirmware !== true) return [];
    return [
        sure
            ? _(
                  'The package also writes modem and bootloader firmware, made for exactly this model. Compare the model number with the guide first.',
              )
            : _(
                  'The package can also write modem and bootloader firmware, made for exactly this model. Compare the model number with the guide first.',
              ),
        _(
            'The phone must not lose power or the cable while the package is installed: it might never start again.',
        ),
    ];
}

/** Said when the running Android is another one than the firmware the install needs. */
export function firmwareWarnings(recipe: RecoveryRecipe | undefined, facts: PhoneFacts): readonly string[] {
    const { androidVersion } = facts;
    if (recipe?.android === undefined || androidVersion === undefined) return [];
    if (Number.parseInt(recipe.android, 10) === androidVersion) return [];
    return [
        fmt(_('The phone runs Android {found}, but this install needs the firmware of Android {needed}.'), {
            found: androidVersion,
            needed: recipe.android,
        }),
    ];
}

/** The newest first, by an ISO date. */
export const newestFirst = (a: Release, b: Release): number => b.date.localeCompare(a.date);
