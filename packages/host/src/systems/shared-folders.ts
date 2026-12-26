// The folders two systems of one phone share: reads the choice, writes it, and brings the Android side.
//
// Writing goes through an opened recovery: the partition of Android's system is not in use there, and the phone
// needs no "Rooted debugging". The updater of the installed Android maps that partition, which lies inside `super`.

import { statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import {
    ANDROID_FILES,
    InstallError,
    NO_USERDEBUG,
    UPDATER,
    VBMETA_HEAD,
    _,
    androidPackage,
    fmt,
    folderList,
    plainRows,
    readFolderList,
    requireSharedFoldersConfirmation,
    requireUnlocked,
    sharingProblems,
    vbmetaFlags,
} from '@phone-bench/core';
import type { PhoneModel, SharedFolder, SharedFoldersPlan } from '@phone-bench/core';

import type { ProgramResult } from '../program.js';
import { makeZip, zipMember } from '../zip.js';
import type { DetectedPhone, PackageOptions, SharedFoldersRequest, SharedFoldersState } from './api.js';
import { isBackedUp } from './backup.js';
import { Sha256, sha256Of } from './files.js';
import { requireUpdater, runPackage } from './open-recovery.js';
import {
    capturedRecovery,
    givenSha256,
    holdsRecovery,
    inOpenRecovery,
    isZip,
    requireBattery,
    requireFile,
    withOpened,
} from './opened.js';
import type { OpenedWork } from './opened.js';
import { withPhone, withRoot } from './partitions.js';
import type { AsRoot } from './partitions.js';
import type { SeenPhone } from './phones.js';
import { COMMAND_MS } from './restart.js';
import type { SystemsContext } from './seams.js';
import { archiveReader } from './unpack.js';

/** The one of LineageOS has 2.4 MB. */
const LARGEST_UPDATER = 32 * 1024 * 1024;

const PARTITION = '/dev/block/by-name/shared';
/** Where the Android side has it; the second place is that of its first form, installed by hand. */
const IN_ANDROID = ['/mnt/phone-bench/shared', '/mnt/shared'];
const OWN = '/mnt/phone-bench-shared';
const CHOICE = 'shared-folders';
const MOUNT = `mkdir -p ${OWN} && mount -t ext4 -o`;
const UNMOUNT = `umount ${OWN} && rmdir ${OWN}`;

/** Each answer has its word in front. `noload`: a look must not repair the file system of a running phone. */
const LOOK = [
    `if [ -b ${PARTITION} ]; then echo "partition yes"; fi`,
    'if grep -qw sdcardfs /proc/filesystems; then echo "view yes"; fi',
    `echo "vbmeta $(head -c ${VBMETA_HEAD} /dev/block/by-name/vbmeta 2>/dev/null | xxd -p | tr -d "\\n")"`,
].join('; ');
const READ = [
    ...IN_ANDROID.map(
        (place, at) =>
            `${at === 0 ? 'if' : 'elif'} mountpoint -q ${place}; then echo "mounted yes"; head -c 4096 ${place}/${CHOICE}`,
    ),
    `elif ${MOUNT} ro,noload,nosuid,nodev,noexec ${PARTITION} ${OWN}; then echo "mounted yes"; head -c 4096 ${OWN}/${CHOICE}; ${UNMOUNT}; fi 2>/dev/null`,
].join('; ');

const writeCommand = (folders: readonly SharedFolder[]): string => {
    const [file, fresh] = [`${OWN}/${CHOICE}`, `${OWN}/${CHOICE}.new`];
    const text = folderList(folders).replaceAll('\n', '\\n');
    // Android's media storage has the number 1023: both systems see the file as their own.
    const write = `rm -f ${fresh} && printf "${text}" > ${fresh} && chown 1023:1023 ${fresh} && chmod 644 ${fresh} && mv -f ${fresh} ${file} && sync && echo "written yes"`;
    return `${MOUNT} rw,nosuid,nodev,noexec ${PARTITION} ${OWN} && { ${write}; ${UNMOUNT}; }`;
};

const INSTALLED = `sha256sum ${ANDROID_FILES.map(({ path }) => `/system/${path}`).join(' ')} 2>/dev/null`;

const bytesHash = (bytes: Uint8Array): string => new Sha256().update(bytes).hex();
const textHash = (text: string): string => bytesHash(new TextEncoder().encode(text));

/** Compares what lies in Android's system with the files of the bench. */
function androidState(stdout: string): SharedFoldersState['android'] {
    const found = new Map(
        [...stdout.matchAll(/^([0-9a-f]{64})\s+\/system\/(\S+)\s*$/gm)].map(([, sha256, path]) => [
            path,
            sha256,
        ]),
    );
    if (found.size === 0) return 'none';
    return ANDROID_FILES.every(({ path, text }) => found.get(path) === textHash(text)) ? 'current' : 'other';
}

type Shell = (command: string) => Promise<ProgramResult>;

const shellOf =
    ({ adb }: SystemsContext, { target }: SeenPhone, asRoot: AsRoot): Shell =>
    (command) =>
        adb.run(['-s', target, 'shell', asRoot(command)], { timeoutMs: COMMAND_MS });

async function readChoice(shell: Shell): Promise<readonly SharedFolder[]> {
    const { stdout } = await shell(READ);
    if (/^mounted yes$/m.test(stdout)) return readFolderList(stdout);
    throw new InstallError(
        _(
            'the phone cannot mount its shared partition. It has to be ext4 without the newest features: Android has an older kernel than Linux.',
        ),
    );
}

async function look(shell: Shell): Promise<Pick<SharedFoldersState, 'partition' | 'problems'>> {
    const said = new Map(
        plainRows((await shell(LOOK)).stdout).map((row) => {
            const [word = '', ...rest] = row.split(' ');
            return [word, rest.join('')];
        }),
    );
    const flags = vbmetaFlags(said.get('vbmeta') ?? '');
    const partition = said.has('partition');
    const problems = sharingProblems({
        partition,
        view: said.has('view'),
        ...(flags !== undefined && { vbmetaFlags: flags }),
    });
    return { partition, problems };
}

/** See `SystemsBackend.sharedFolders`. */
export const sharedFolders = (context: SystemsContext, port: string): Promise<SharedFoldersState> =>
    withPhone(context, port, 'phone-bench system-shared-folders', (phone) =>
        withRoot(context, phone, async (asRoot) => {
            const shell = shellOf(context, phone, asRoot);
            const seen = await look(shell);
            const inAndroid = phone.facts.link === 'adb';
            return {
                ...seen,
                folders: seen.partition ? await readChoice(shell) : [],
                android: inAndroid ? androidState((await shell(INSTALLED)).stdout) : 'unknown',
            };
        }),
    );

/** Takes the updater out of the zip of an Android. */
async function updaterOf(rom: string): Promise<Uint8Array> {
    const bytes = await zipMember(archiveReader(rom), statSync(rom).size, UPDATER, LARGEST_UPDATER);
    // Only the updater of a system with dynamic partitions knows this word.
    if (new TextDecoder('latin1').decode(bytes).includes('map_partition')) return bytes;
    throw new InstallError(
        fmt(_('the installer of {file} cannot reach the system partition of this phone'), {
            file: basename(rom),
        }),
    );
}

/** See `SystemsBackend.planSharedFolders`. */
export async function planSharedFolders(
    context: SystemsContext,
    model: PhoneModel,
    phone: DetectedPhone,
    request: SharedFoldersRequest,
): Promise<SharedFoldersPlan> {
    const { port, facts, problem } = phone;
    const wanted = givenSha256(request.sha256);
    const file = request.rom === undefined ? undefined : requireFile(request.rom);
    if (problem !== undefined) throw new InstallError(problem);
    requireUnlocked(facts);
    requireBattery(phone);
    let rom: SharedFoldersPlan['rom'];
    if (file !== undefined) {
        await requireUpdater(file, basename(file));
        const updaterSha256 = bytesHash(await updaterOf(file));
        const sha256 = await sha256Of(file);
        if (wanted !== undefined && wanted !== sha256) {
            throw new InstallError(
                fmt(_('the checksum of {file} is wrong; the file is not used'), { file: basename(file) }),
            );
        }
        rom = { file, sha256, checked: wanted !== undefined, updaterSha256 };
    }
    const recovery =
        request.recovery !== undefined
            ? requireFile(request.recovery)
            : file !== undefined && isZip(file) && (await holdsRecovery(file))
              ? file
              : capturedRecovery(context, model.codename);
    // Opened here already: no question that ends in a refusal.
    const recoverySha256 = await withOpened(context, recovery, undefined, (_image, _directory, found) =>
        Promise.resolve(found),
    );
    return {
        model,
        port,
        folders: request.folders,
        ...(rom !== undefined && { rom }),
        recovery,
        recoverySha256,
        recoveryGiven: request.recovery !== undefined,
        backedUp: facts.backedUp === true || isBackedUp(context, facts.serial),
    };
}

/** Installs or renews the files in Android's system. */
async function installAndroidSide(
    context: SystemsContext,
    { phone, directory, begin }: OpenedWork,
    { file, updaterSha256 }: NonNullable<SharedFoldersPlan['rom']>,
): Promise<void> {
    // The bytes that go into the package, not the file again: that could change in between.
    const updater = await updaterOf(file);
    if (bytesHash(updater) !== updaterSha256) {
        throw new InstallError(_('the image changed since it was checked; run the command again'));
    }
    const members = new Map([[UPDATER, updater]]);
    for (const [name, text] of androidPackage()) members.set(name, new TextEncoder().encode(text));
    const path = join(directory, 'shared-folders.zip');
    writeFileSync(path, makeZip(members), { mode: 0o600 });
    try {
        await runPackage(context, phone, { path, sha256: await sha256Of(path) }, begin);
    } catch (error) {
        if (!(error instanceof InstallError) || !error.message.includes(NO_USERDEBUG)) throw error;
        throw new InstallError(
            _(
                'the installed Android is no userdebug build: it would not start the files of the bench. All builds of LineageOS are one. Nothing was changed.',
            ),
        );
    }
}

/** See `SystemsBackend.shareFolders`. */
export async function shareFolders(
    context: SystemsContext,
    plan: SharedFoldersPlan,
    options: PackageOptions,
): Promise<SharedFoldersState> {
    requireSharedFoldersConfirmation(plan, options.confirm);
    const { model, port, folders, rom, recovery, recoverySha256 } = plan;
    const work = async (opened: OpenedWork, asRoot: AsRoot): Promise<SharedFoldersState> => {
        const shell = shellOf(context, opened.phone, asRoot);
        const seen = await look(shell);
        // The choice alone needs only the partition.
        const [problem] = rom !== undefined || !seen.partition ? seen.problems : [];
        if (problem !== undefined) throw new InstallError(problem);
        await readChoice(shell);
        if (rom === undefined) opened.begin();
        else await installAndroidSide(context, opened, rom);
        const answer = await shell(writeCommand(folders));
        const written = await readChoice(shell);
        if (!/^written yes$/m.test(answer.stdout) || folderList(written) !== folderList(folders)) {
            throw new InstallError(
                _('the choice did not arrive on the shared partition; run the command again'),
            );
        }
        return { ...seen, folders: written, android: rom === undefined ? 'unknown' : 'current' };
    };
    const { result } = await inOpenRecovery<SharedFoldersState>(
        context,
        {
            model,
            port,
            recovery,
            recoverySha256,
            stay: false,
            purpose: 'phone-bench system-shared-folders',
            reason: _('The shared folders of a phone are being changed'),
        },
        options,
        (opened, without) => withRoot(context, opened.phone, (asRoot) => work(opened, asRoot), without),
    );
    return result;
}
