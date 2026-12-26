// The install LineageOS and /e/OS share: their recovery goes on with fastboot, the system with sideload.
//
// Source of the steps: github.com/LineageOS/lineage_wiki, _includes/templates/
// recovery_install_fastboot_generic.md, device_specific/before_recovery_install_boot_stack.md,
// device_install.md and snippets/recovery_reboot.md. doc.e.foundation has the same steps.

import { _, fmt } from '../../i18n.js';
import type { KeyId } from '../../guide/profiles.js';
import { RECOVERY_ROLE } from '../types.js';
import type { InstallStep, Partition, PhoneFacts, PhoneModel, Release } from '../types.js';
import { byCodename } from './table.js';
import type { PhoneProvider } from './table.js';

/**
 * From the bootloader into the recovery: a command, the bootloader's menu, or keys on a phone that is
 * off. `again`: release the power key at the logo and press it again.
 */
export type RecoveryEntry = 'command' | 'menu' | 'hold-up' | 'hold-down' | 'again-up' | 'again-down';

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
    /** The model numbers the guide of a phone with a recipe names. */
    readonly models?: readonly string[];
}

function manualNote(reason: ManualReason): string {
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
    menu: () =>
        _('Select the recovery in the menu of the bootloader with the volume keys and confirm with Power.'),
} as const;

const KEYS: Readonly<Record<keyof typeof HOLD, readonly KeyId[]>> = {
    'hold-up': ['volume-up', 'power'],
    'hold-down': ['volume-down', 'power'],
    'again-up': ['volume-up', 'power'],
    'again-down': ['volume-down', 'power'],
    menu: ['volume-up', 'volume-down', 'power'],
};

function enterRecovery(entry: RecoveryEntry): InstallStep {
    if (entry === 'command') return { kind: 'reboot', to: 'recovery', opened: 'skip' };
    const text = HOLD[entry];
    return {
        kind: 'person',
        keys: KEYS[entry],
        opened: 'skip',
        text: () => `${text()} ${_('Do not start the old system: it would replace the new recovery.')}`,
    };
}

/** The phone runs the maker's own Android in the version the install needs. */
const hasFirmware = ({ android }: RecoveryRecipe, { makerSystem, androidVersion }: PhoneFacts): boolean =>
    android !== undefined && makerSystem === true && androidVersion === Number.parseInt(android, 10);

/**
 * From the new recovery to the installed system without a hand on the phone. "Format data" of the recovery
 * is an erase of `userdata` and `metadata` too (install/wipe_data.cpp); the new system formats both again.
 */
const HANDS_FREE_STEPS: readonly InstallStep[] = [
    { kind: 'erase', partition: 'userdata' },
    { kind: 'erase', partition: 'metadata' },
    { kind: 'reboot', to: 'sideload' },
    { kind: 'sideload', file: 'package', restarts: true },
];

function recoverySteps(
    recipe: RecoveryRecipe,
    system: string,
    facts: PhoneFacts,
    handsFree: boolean,
): readonly InstallStep[] {
    const { android, recovery, enter } = recipe;
    const before = imageRoles(recipe);
    return [
        // A wrong firmware can damage the phone, and the bootloader does not name the version.
        ...(android === undefined || hasFirmware(recipe, facts)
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
        { kind: 'flash', partition: recovery, file: RECOVERY_ROLE },
        ...(handsFree ? HANDS_FREE_STEPS : byHand(enter)),
    ];
}

function byHand(enter: RecoveryEntry): readonly InstallStep[] {
    return [
        enterRecovery(enter),
        {
            kind: 'person',
            text: () =>
                _(
                    'In the recovery select "Factory reset", then "Format data / factory reset" and confirm. Go back and select "Apply update", then "Apply from ADB".',
                ),
            until: 'sideload',
            opened: 'skip',
        },
        { kind: 'sideload', file: 'package' },
        {
            kind: 'person',
            opened: 'restart',
            text: () =>
                _(
                    'When the recovery reports success, go back to its main menu and select "Reboot system now". If it asks to restart into the recovery first, select No. The first start can take 15 minutes.',
                ),
        },
    ];
}

/**
 * What LineageOS and /e/OS have in common; `sure` as in `packageWarnings`. `handsFree`: the codenames
 * of phones without slots whose fstab marks `userdata` and `metadata` as `formattable`, and whose
 * bootloader writes `misc`.
 */
export function recoveryProvider(
    phones: readonly RecoveryPhone[],
    system: string,
    sure: boolean,
    index: (model: PhoneModel) => string,
    handsFree: readonly string[] = [],
) {
    const find = byCodename(phones);
    const recipeOf = (model: PhoneModel): RecoveryRecipe | undefined => find(model)?.recipe;
    return {
        phones,
        supports: (model) => find(model) !== undefined,
        support: (model) => (recipeOf(model) === undefined ? 'guided' : 'automatic'),
        notes: (model) => {
            const manual = find(model)?.manual;
            return manual === undefined ? [] : [manualNote(manual)];
        },
        sources: (model) => (recipeOf(model) === undefined ? [] : [{ url: index(model) }]),
        steps: (model, _release, facts) => {
            const recipe = recipeOf(model);
            if (recipe === undefined) return [];
            return recoverySteps(recipe, system, facts, handsFree.includes(model.codename));
        },
        warnings: (model, _release, facts) => [
            ...modelWarnings(find(model), facts),
            ...packageWarnings(recipeOf(model), sure, hasGuideNumber(find(model), facts)),
            ...firmwareWarnings(recipeOf(model), facts),
        ],
        recipeOf,
    } satisfies Partial<PhoneProvider> & { recipeOf: unknown };
}

/** `sure`: the project says so of its own package, not only of the one it is built from. */
function packageWarnings(
    recipe: RecoveryRecipe | undefined,
    sure: boolean,
    checked: boolean,
): readonly string[] {
    if (recipe?.shipsFirmware !== true) return [];
    return [
        checked
            ? _('The package can also write modem and bootloader firmware. It is made for this model number.')
            : sure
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

/** The phone has shown a model number that its guide names. */
function hasGuideNumber(phone: RecoveryPhone | undefined, facts: PhoneFacts): boolean {
    const own = facts.model?.trim().toUpperCase();
    return own !== undefined && phone?.models?.some((number) => number.toUpperCase() === own) === true;
}

/** One codename can stand for phones with different firmware; only the model number tells them apart. */
function modelWarnings(phone: RecoveryPhone | undefined, facts: PhoneFacts): readonly string[] {
    if (phone?.recipe === undefined || phone.models === undefined) return [];
    if (hasGuideNumber(phone, facts)) return [];
    return [
        fmt(
            _(
                'The guide is for the model numbers {models}. Compare yours in the settings under "About phone", and do not install when it is another one.',
            ),
            { models: phone.models.join(', ') },
        ),
    ];
}

/** Said when the running Android is another one than the firmware the install needs. */
function firmwareWarnings(recipe: RecoveryRecipe | undefined, facts: PhoneFacts): readonly string[] {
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
