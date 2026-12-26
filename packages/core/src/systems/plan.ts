// From a release to steps, and the checks before and during a run.

import { UsageError } from '../errors.js';
import { _, fmt } from '../i18n.js';
import { hex, sha1, utf8 } from '../xiaomi/digest.js';
import { InstallError } from './errors.js';
import { evidenceFor, evidenceHint } from './evidence.js';
import type { SystemProvider } from './provider.js';
import { WRITABLE_PARTITIONS } from './types.js';
import type { ImageFile, InstallPlan, InstallStep, Match, PhoneFacts, PhoneModel, Release } from './types.js';

const SHA256 = /^[0-9a-f]{64}$/;

const broken = (reason: string): InstallError =>
    new InstallError(fmt(_('this install plan is not safe to run: {reason}'), { reason }));

const ERASABLE: readonly string[] = ['boot', 'dtbo', 'userdata', 'metadata'];

const isHttps = (url: string): boolean => /^https:\/\/[^\s/]+\/\S*$/.test(url);

function checkFile(file: ImageFile): void {
    const { check, unpack } = file;
    const signature = check.kind === 'sha256' ? undefined : check.signature;
    const urls = [
        file.url,
        ...(check.kind === 'sha256-file' ? [check.url] : []),
        ...(signature === undefined ? [] : [signature.url]),
    ];
    if (!urls.every(isHttps)) throw broken(fmt(_('{file} does not come over https'), { file: file.name }));
    if (check.kind === 'sha256' && !SHA256.test(check.sha256)) {
        throw broken(fmt(_('{file} has no valid checksum'), { file: file.name }));
    }
    // The names become paths on this computer.
    const paths = [
        file.role,
        file.name,
        ...(unpack !== undefined && 'member' in unpack ? [unpack.member] : []),
    ];
    if (paths.some((path) => path === '' || path.startsWith('/') || path.split('/').includes('..'))) {
        throw broken(fmt(_('{file} is not a plain file name'), { file: file.name }));
    }
    if (file.role.includes('/') || file.name.includes('/')) {
        throw broken(fmt(_('{file} is not a plain file name'), { file: file.name }));
    }
}

/** Refuses files that would leave their directory, come without https or cannot be checked. */
export function checkFiles(files: readonly ImageFile[]): void {
    if (new Set(files.map(({ role }) => role)).size !== files.length) {
        throw broken(_('two files have the same role'));
    }
    files.forEach(checkFile);
}

/** Refuses a plan that writes outside the list or names a file it does not have. */
export function checkSteps(release: Release, steps: readonly InstallStep[]): void {
    const roles = new Set(release.files.map(({ role }) => role));
    checkFiles(release.files);
    if (steps.length === 0) throw broken(_('it has no steps'));
    for (const step of steps) {
        // The lists are types, but the steps can come from a table: check them again.
        if (step.kind === 'flash' && !(WRITABLE_PARTITIONS as readonly string[]).includes(step.partition)) {
            throw broken(fmt(_('it writes the partition {partition}'), { partition: step.partition }));
        }
        if (step.kind === 'erase' && !ERASABLE.includes(step.partition)) {
            throw broken(fmt(_('it erases the partition {partition}'), { partition: step.partition }));
        }
        if ('file' in step && !roles.has(step.file)) {
            throw broken(fmt(_('it has no file {file}'), { file: step.file }));
        }
    }
}

/**
 * The step that needs the bootloader before anything has started it, or -1. The
 * steps of a provider begin there; a person who only checks something is no restart.
 */
export function firstBootloaderStep(steps: readonly InstallStep[]): number {
    const index = steps.findIndex((step) => step.kind !== 'person' || step.until !== undefined);
    const kind = steps[index]?.kind;
    return kind === 'flash' || kind === 'erase' || kind === 'boot' ? index : -1;
}

/** The steps with the restart into the bootloader, for a phone that runs its system or recovery. */
function fromWhereItIs(steps: readonly InstallStep[], { link }: PhoneFacts): readonly InstallStep[] {
    const index = firstBootloaderStep(steps);
    if (index === -1 || (link !== 'adb' && link !== 'recovery' && link !== 'sideload')) return steps;
    return [...steps.slice(0, index), { kind: 'reboot', to: 'bootloader' }, ...steps.slice(index)];
}

const stepKey = (step: InstallStep): string =>
    JSON.stringify(step.kind === 'person' ? { kind: step.kind, until: step.until } : step);

/** The plan of an install. Pure: nothing is fetched or written. */
export function planInstall(
    provider: SystemProvider,
    model: PhoneModel,
    release: Release,
    facts: PhoneFacts,
): InstallPlan {
    if (provider.support(model) !== 'automatic') {
        throw new UsageError(
            fmt(_('the bench cannot install {system} on this phone itself; see {url}'), {
                system: provider.info.name,
                url: provider.url(model),
            }),
        );
    }
    if (release.system !== provider.info.id || release.codename !== model.codename) {
        throw broken(_('the release is for another phone or system'));
    }
    const steps = fromWhereItIs(provider.steps(model, release, facts), facts);
    checkSteps(release, steps);
    const evidence = evidenceFor(provider.info.id, model.codename);
    // Two files can be members of one archive, which is downloaded once.
    const sizes = [...new Map(release.files.map(({ url, size }) => [url, size])).values()];
    return {
        id: hex(sha1(utf8([JSON.stringify(release), ...steps.map(stepKey)].join('\n')))).slice(0, 10),
        model,
        release,
        evidence,
        steps,
        ...(facts.currentSlot !== undefined && { slot: facts.currentSlot }),
        erases: [_('Everything on the phone: apps, photos, messages and accounts.')],
        warnings: [
            ...(provider.warnings?.(model, release, facts) ?? []),
            ...(evidence.kind === 'worked' ? [] : [evidenceHint(evidence)]),
            ...(steps.some((step) => 'opened' in step && step.opened !== undefined)
                ? [
                      _(
                          'Where the phone allows it, the bench does the steps in the recovery itself: it starts the recovery from memory, open for this computer only, erases the data and installs the package. The recovery does not check the signature of the package then; the bench has checked its checksum or signature.',
                      ),
                  ]
                : []),
            ...(facts.backedUp === true
                ? []
                : [
                      _(
                          'There is no backup of the data that exists only in this phone, such as its IMEI and its calibration. The bench does not write to it, but no download can replace it. It saves it before the install when the phone allows that.',
                      ),
                  ]),
            _('Back up what you want to keep. The bench cannot bring it back.'),
        ],
        ...(sizes.every((size) => size !== undefined) && {
            downloadBytes: sizes.reduce((sum, size) => sum + size, 0),
        }),
    };
}

/** What the person has to type or pass. It names the phone and its USB port, so a stale one does not fit. */
export function installConfirmation(plan: InstallPlan, port: string): string {
    return `INSTALL ${plan.release.system} ON ${plan.model.codename} AT ${port} ${plan.id}`;
}

export function requireConfirmation(plan: InstallPlan, port: string, given: string | undefined): void {
    if (given === installConfirmation(plan, port)) return;
    throw new UsageError(
        fmt(_("an install erases the phone and must be confirmed with '{phrase}'"), {
            phrase: installConfirmation(plan, port),
        }),
    );
}

/** Refuses a phone that is not surely this model. */
export function requireModel({ vendor, name, codename }: PhoneModel, match: Match): void {
    if (match.kind === 'exact' && match.model.codename === codename) return;
    throw new InstallError(
        fmt(_('the phone on the cable is not a {phone}; the bench does not write to it'), {
            phone: `${vendor} ${name}`,
        }),
    );
}

/** Refuses a locked bootloader, and one that does not say. */
export function requireUnlocked({ link, unlocked }: PhoneFacts): void {
    // Android's word is enough for a no: it saves the download and the restart.
    if (unlocked === false) {
        throw new InstallError(
            _('the bootloader is locked. Unlock it with the way the manufacturer offers, then try again.'),
        );
    }
    // Only the bootloader says yes for sure, and it is the one that writes.
    if (unlocked === true || (link !== 'fastboot' && link !== 'fastbootd')) return;
    throw new InstallError(
        _('the phone does not say whether its bootloader is unlocked; the bench does not write to it'),
    );
}

/**
 * Refuses a phone that is not the one of the plan or cannot take it. The host
 * calls this again after every restart of the phone, before the next write.
 */
export function requireReady(plan: InstallPlan, match: Match, facts: PhoneFacts): void {
    requireModel(plan.model, match);
    if (facts.batteryOk === false) {
        throw new InstallError(_('the battery is too low; charge the phone first'));
    }
    if (facts.unlocked !== false && facts.installScreen === plan.release.system) return;
    requireUnlocked(facts);
}

/**
 * Refuses a phone that changed its slot since the plan was made: an Android with an update pending does
 * that at its next start. Only for the time before the first write; an install may change the slot itself.
 */
export function requireSlot({ slot }: InstallPlan, { currentSlot }: PhoneFacts): void {
    if (slot === undefined || currentSlot === undefined || slot === currentSlot) return;
    throw new InstallError(
        fmt(
            _(
                'the phone runs from slot {now} now, and the plan was made for slot {planned}. Start its Android once, then make the plan again',
            ),
            { now: currentSlot, planned: slot },
        ),
    );
}

/** One step for a person. */
export function stepText(step: InstallStep): string {
    switch (step.kind) {
        case 'flash':
            return fmt(_('Write {file} to the partition {partition}'), {
                file: step.file,
                partition: step.partition,
            });
        case 'erase':
            return fmt(_('Erase the partition {partition}'), { partition: step.partition });
        case 'boot':
            return fmt(_('Start {file} once, without writing it'), { file: step.file });
        case 'reboot':
            if (step.to === 'bootloader') return _('Restart into the bootloader');
            if (step.to === 'recovery') return _('Restart into the recovery');
            if (step.to === 'sideload')
                return _('Restart into the recovery, which then waits for the system');
            return _('Restart into the new system');
        case 'sideload':
            return fmt(
                step.restarts === true
                    ? _(
                          'Send {file} to the recovery. It installs the system and starts it; the first start can take 15 minutes.',
                      )
                    : _('Send {file} to the recovery'),
                { file: step.file },
            );
        case 'person':
            return step.text();
    }
}
