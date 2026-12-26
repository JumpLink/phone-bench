// The one question before the bench does something that can erase data.
//
// The terminal, the MCP server and the app all ask the same: what it will do,
// what that means, and yes or no. Nobody has to type a phrase.

import { _, fmt } from './i18n.js';
import type { TryPlan } from './porting/index.js';
import { PHONE_MODELS, PROVIDERS, findProvider } from './systems/index.js';
import { SHARED_FOLDERS, folderNames, partitionSizeText } from './systems/index.js';
import type {
    AndroidUpdatePlan,
    InstallPlan,
    PackagePlan,
    PartitionChangePlan,
    SharedFoldersPlan,
} from './systems/index.js';

export interface Question {
    readonly title: string;
    /** Which phone it is about, then what a yes means. */
    readonly consequences: readonly string[];
    /** The words on the button for yes. */
    readonly yes: string;
}

const fileName = (path: string): string => (path.split('/').at(-1) ?? '').replace(/\p{Cc}/gu, '?');

const noBackup = (): string =>
    _(
        'The bench finds no backup of the data that exists only in this phone, such as its IMEI and its calibration. system-backup makes one.',
    );

export function installQuestion({ model, release, erases, warnings }: InstallPlan, port: string): Question {
    const system = findProvider(PROVIDERS, release.system)?.info.name ?? release.system;
    return {
        title: fmt(_('Erase the {phone} and install {system} {version}?'), {
            phone: `${model.vendor} ${model.name}`,
            system,
            version: release.version,
        }),
        consequences: [
            fmt(_('This is about the phone at USB port {port}.'), { port }),
            fmt(_('This will be erased: {what}'), { what: erases.join(' ') }),
            ...warnings,
            _('Leave the phone on the cable until the end.'),
        ],
        yes: _('Erase and install'),
    };
}

/** `product` is what the bootloader calls the phone, not always its codename. */
export function unlockQuestion(product: string, serial: string): Question {
    const model = PHONE_MODELS.find(
        ({ codename, aliases }) => codename === product || aliases.includes(product),
    );
    const phone = model === undefined ? product : `${model.vendor} ${model.name}`;
    return {
        title: fmt(_('Erase the {phone} and unlock its bootloader?'), { phone }),
        consequences: [
            fmt(_('This is about the phone with the serial number {serial}.'), { serial }),
            _('Everything on the phone is erased: apps, photos, messages and accounts.'),
            _('The bench cannot bring it back. Back up what you want to keep.'),
            _('Whoever holds the unlocked phone can put another system on it.'),
            _('Banking and payment apps may refuse to run, and the warranty may end.'),
        ],
        yes: _('Erase and unlock'),
    };
}

export function tryQuestion({ model, port, image, findings, backedUp }: TryPlan): Question {
    return {
        title: fmt(_('Start {file} on the {phone}?'), {
            file: fileName(image),
            phone: `${model.vendor} ${model.name}`,
        }),
        consequences: [
            fmt(_('This is about the phone at USB port {port}.'), { port }),
            _('The phone restarts, and starts the image once from memory. The bench writes nothing to it.'),
            _('But the image runs with full rights: it can change or erase everything on the phone.'),
            ...(backedUp ? [] : [noBackup()]),
            ...findings.filter(({ kind }) => kind === 'look').map(({ text }) => text),
        ],
        yes: _('Start the image'),
    };
}

export function packageQuestion(plan: PackagePlan): Question {
    const { model, port, file, checked, erases, backedUp, stay } = plan;
    return {
        title: fmt(_('Install {file} on the {phone}?'), {
            file: fileName(file),
            phone: `${model.vendor} ${model.name}`,
        }),
        consequences: [
            fmt(_('This is about the phone at USB port {port}.'), { port }),
            _(
                'The phone starts its recovery from memory, open for this computer only. Nobody has to touch the phone.',
            ),
            erases.length > 0
                ? fmt(_('THE FILE ERASES DATA, or its script speaks of it: {lines}'), {
                      lines: erases.join(' / '),
                  })
                : _('The bench found no word about erasing in the script of the file. That is no promise.'),
            _('The file runs with full rights: it can change or erase everything on the phone.'),
            checked
                ? _(
                      'The file has the checksum you gave. The recovery does not check its signature on this way.',
                  )
                : _(
                      'NOTHING VOUCHES FOR THIS FILE: you gave no checksum, and the recovery does not check its signature on this way.',
                  ),
            ...(backedUp ? [] : [noBackup()]),
            stay
                ? _('Afterwards the phone stays in its recovery.')
                : _('Afterwards the phone restarts into its system.'),
            _('Leave the phone on the cable until the end.'),
        ],
        yes: _('Install the file'),
    };
}

const givenRecovery = (path: string): string =>
    fmt(
        _(
            'The recovery you gave, {file}, starts on the phone with full rights. NOTHING VOUCHES FOR IT: it can change or erase everything.',
        ),
        { file: fileName(path) },
    );

export function sharedFoldersQuestion(plan: SharedFoldersPlan): Question {
    const { model, port, folders, rom, recovery, recoveryGiven, backedUp } = plan;
    const left = SHARED_FOLDERS.filter((name) => !folders.includes(name));
    const file = fileName(rom?.file ?? '');
    return {
        title: fmt(_('Change the folders the two systems of the {phone} share?'), {
            phone: `${model.vendor} ${model.name}`,
        }),
        consequences: [
            fmt(_('This is about the phone at USB port {port}.'), { port }),
            _(
                'The phone starts its recovery from memory, open for this computer only. Nobody has to touch the phone.',
            ),
            ...(folders.length > 0
                ? [
                      fmt(_('Both systems share: {names}'), { names: folderNames(folders) }),
                      _(
                          'THE SHARED FOLDERS ARE NOT ENCRYPTED, unlike the other files of Android: whoever holds the phone can read them, without its PIN.',
                      ),
                      _(
                          'What lies in these folders now moves to the shared partition when each system starts the next time. Nothing is overwritten.',
                      ),
                  ]
                : []),
            ...(left.length > 0
                ? [
                      fmt(_('Not shared: {names}'), { names: folderNames(left) }),
                      _(
                          'If one of them was shared before, its files stay on the shared partition. The two systems only stop showing them.',
                      ),
                  ]
                : []),
            ...(rom === undefined
                ? [
                      _(
                          "Only the choice is written. If Android does not have the bench's files for this yet, it shares nothing; the bench installs them with the zip of the installed Android.",
                      ),
                  ]
                : [
                      _(
                          'The bench puts five small files into the system partition of Android, or renews them. LineageOS keeps them in an update. This Android then also clears the note that would make every restart come back to it.',
                      ),
                      rom.checked
                          ? fmt(
                                _(
                                    'The installer inside {file} does that with full rights. The file has the checksum you gave.',
                                ),
                                { file },
                            )
                          : fmt(
                                _(
                                    'The installer inside {file} does that with full rights. NOTHING VOUCHES FOR THIS FILE: you gave no checksum.',
                                ),
                                { file },
                            ),
                  ]),
            ...(recoveryGiven ? [givenRecovery(recovery)] : []),
            ...(backedUp || (rom === undefined && !recoveryGiven) ? [] : [noBackup()]),
            _('Afterwards the phone restarts. Leave it on the cable until the end.'),
        ],
        yes: _('Change the folders'),
    };
}

export function androidUpdateQuestion(plan: AndroidUpdatePlan): Question {
    const { model, port, file, checked, writes, boot, recovery, recoveryGiven, backedUp } = plan;
    return {
        title: fmt(_('Update the Android of the {phone} with {file}?'), {
            phone: `${model.vendor} ${model.name}`,
            file: fileName(file),
        }),
        consequences: [
            fmt(_('This is about the phone at USB port {port}.'), { port }),
            _(
                'The phone starts its recovery from memory, open for this computer only. Nobody has to touch the phone.',
            ),
            fmt(_('The zip replaces Android. By its install script it writes these partitions: {names}'), {
                names: writes.join(', '),
            }),
            boot === undefined
                ? _(
                      'The bench saves the start image of the Linux on this computer first, and writes it back into the boot partition afterwards.',
                  )
                : fmt(_('Afterwards {file} goes into the boot partition, for the Linux.'), {
                      file: fileName(boot.file),
                  }),
            _('The new Android goes into the recovery partition. The data of both systems stays.'),
            _('If the update breaks off, Android may not start until it is run again.'),
            checked
                ? _('The zip has the checksum you gave. Its installer runs with full rights.')
                : _(
                      'NOTHING VOUCHES FOR THE ZIP: you gave no checksum. Its installer runs with full rights, and the bench cannot check that it does only what the script says.',
                  ),
            ...(recoveryGiven ? [givenRecovery(recovery)] : []),
            ...(backedUp ? [] : [noBackup()]),
            _('Afterwards the phone restarts. Leave it on the cable until the end.'),
        ],
        yes: _('Update Android'),
    };
}

/** Before `shared` is made or taken away: the only place where the bench writes a partition table. */
export function partitionQuestion(plan: PartitionChangePlan): Question {
    const {
        model,
        port,
        change,
        linux,
        linuxNow,
        shared,
        lost,
        brokeOff,
        recovery,
        recoveryGiven,
        backedUp,
    } = plan;
    const make = change === 'make';
    const phone = `${model.vendor} ${model.name}`;
    const sizes = { now: partitionSizeText(linuxNow.bytes), after: partitionSizeText(linux.bytes) };
    const own = [
        fmt(_('This is about the phone at USB port {port}.'), { port }),
        ...(brokeOff
            ? [
                  _(
                      'An earlier change of the partition table broke off. This ends it in the direction without "shared".',
                  ),
              ]
            : []),
        ...(make
            ? [
                  fmt(_('Linux gets smaller, from {now} to {after}. It uses {used}.'), {
                      ...sizes,
                      used: partitionSizeText(linuxNow.used),
                  }),
                  fmt(_('The room behind it becomes the partition "shared" with {size}.'), {
                      size: partitionSizeText(shared?.bytes ?? 0),
                  }),
                  _(
                      'THE SHARED FOLDERS ARE NOT ENCRYPTED, unlike the other files of Android: whoever holds the phone can read them, without its PIN.',
                  ),
              ]
            : [
                  ...(shared === undefined
                      ? []
                      : [
                            lost === undefined
                                ? _(
                                      'ALL FILES IN THE SHARED FOLDERS ARE LOST. Copy them somewhere else first.',
                                  )
                                : fmt(
                                      _(
                                          'ALL FILES IN THE SHARED FOLDERS ARE LOST, up to {size}. Copy them somewhere else first.',
                                      ),
                                      { size: partitionSizeText(lost) },
                                  ),
                        ]),
                  fmt(_('Linux gets the room back, from {now} to {after}.'), sizes),
              ]),
        _(
            'LINUX CAN BE LOST when the phone loses its power while its file system changes. The bench has no backup of it: save the files you need first.',
        ),
        ...(plan.fromSha256 === plan.toSha256
            ? []
            : [
                  _(
                      'The bench writes the partition table of the phone. A mistake there can cost the whole phone. It saves the old table on this computer first and reads the new one back.',
                  ),
              ]),
        _(
            'The phone starts its recovery from memory, open for this computer only, and once more in between. Nobody has to touch the phone.',
        ),
        ...(recoveryGiven ? [givenRecovery(recovery)] : []),
        ...(backedUp ? [] : [noBackup()]),
        _('Afterwards the phone restarts. Leave it on the cable until the end.'),
    ];
    return {
        title: make
            ? fmt(_('Make a partition for the shared folders on the {phone}?'), { phone })
            : fmt(_('Take the partition for the shared folders away from the {phone}?'), { phone }),
        consequences: own,
        yes: make ? _('Make the partition') : _('Take it away'),
    };
}

/** The question as plain text, for a terminal or a chat. */
export const questionText = ({ title, consequences }: Question): string =>
    [title, '', ...consequences.map((text) => `- ${text}`)].join('\n');
