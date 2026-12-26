// The files that make Android share folders with a Linux beside it, and the package that installs them.
//
// Tried on a Mi 10T Pro with LineageOS 24, whose kernel is 4.19. The Linux side does the same with its own folders;
// for Atoll it is in `atoll/device/xiaomi-apollon`. Both read the choice from a file on the partition `shared`.
// `sdcardfs` gives Android's media storage a view of the partition in which every file has the right owner.

import { UPDATER_SCRIPT } from './package.js';

/** Starts the script once the files of the person are readable. */
const SHARE_RC = `service shared_folders /system/bin/sh /system/etc/shared-folders.sh
    user root
    group root
    seclabel u:r:su:s0
    disabled
    oneshot

# the user's files are readable from here on
on property:sys.user.0.ce_available=true
    start shared_folders
`;

/** Mounts the partition and lays its folders over those of the person. */
const SHARE_SCRIPT = `#!/system/bin/sh
# Folders that Android and the Linux beside it share. They lie in an ext4 partition named "shared"; its file
# "shared-folders" names them, one per line. Linux does the same with its own folders, so both show the same files.
# Only root gets through ROOM: the view lets every app read, and an app has to ask for the folders of the person.
ROOM=/mnt/phone-bench
D=/dev/block/by-name/shared M=$ROOM/shared U=/data/media/0
# what Android's media storage reads and writes, and the same view of the shared partition: every file belongs to 1023
P=/mnt/pass_through/0/emulated/0 V=$ROOM/view
say() { log -t shared-folders "$*"; }
[ -b $D ] || exit 0
mkdir -p $ROOM && chown 0:0 $ROOM && chmod 700 $ROOM || exit 1
mkdir -p $M
mountpoint -q $M || mount -t ext4 -o nosuid,nodev,noexec,noatime,fscontext=u:object_r:labeledfs:s0,context=u:object_r:media_rw_data_file:s0 $D $M || { say "cannot mount"; exit 1; }
mkdir -p $V
mountpoint -q $V || mount -t sdcardfs -o nosuid,nodev,noexec,noatime,fsuid=1023,fsgid=1023,gid=9997,mask=7,derive_gid,default_normal,userid=0 $M $V || { say "no view"; exit 1; }
# else what is laid over one folder below shows in the other one of the same files too
mount -o private none $V || say "the view is not private"
until mountpoint -q \${P%/0}; do sleep 1; done

# Linux can leave links there, and this runs as root: only where the path is what it says
real() { [ "$(realpath "$1")" = "$1" ]; }

# what was in the folder before moves into the shared one; nothing is overwritten
gather() {
	(cd "$1" && find . -xdev -type f ! -path '*/.thumbnails/*' | while IFS= read -r f; do
		f=\${f#./}; to=$2/$f
		real "$(dirname "$to")" || [ ! -e "$(dirname "$to")" ] || continue
		[ ! -e "$to" ] || to=$(dirname "$to")/android-$(basename "$to")
		mkdir -p "$(dirname "$to")" && real "$(dirname "$to")" && [ ! -L "$to" ] && mv -n "$f" "$to"
	done)
	chown -hR 1023:1023 "$2"
}

share() { # NAME FOLDER
	mountpoint -q "$P/$2" && return
	# before mkdir and chown: they would follow a link
	if [ -L "$M/\${1%%/*}" ] || [ -L "$M/$1" ]; then say "$1 is a link"; return; fi
	mkdir -p "$M/$1" "$U/$2"
	real "$M/$1" || { say "$1 is a link"; return; }
	chown 1023:1023 "$M/$1"
	chmod 2775 "$M/$1"
	gather "$U/$2" "$M/$1"
	mount -o bind "$V/$1" "$P/$2" && say "$2" || say "cannot share $2"
}

wanted() { grep -qx "$1" $M/shared-folders 2>/dev/null; }
if wanted pictures; then
	share pictures Pictures
	share pictures/Camera DCIM/Camera
	# the same photos a second time: out of sight
	[ -L $M/.empty ] || { mkdir -p $M/.empty && chown 1023:1023 $M/.empty; }
	mountpoint -q $P/Pictures/Camera || ! real $M/.empty || mount -o bind $V/.empty $P/Pictures/Camera
fi
wanted videos && share videos Movies
wanted music && share music Music
wanted downloads && share downloads Download
wanted documents && share documents Documents
# Android lists only what it was told of: look again for what Linux wrote
until [ "$(getprop sys.boot_completed)" = 1 ]; do sleep 1; done
content call --uri content://media --method scan_volume --arg external_primary >/dev/null
`;

const DUAL_BOOT_RC = `service dual_boot /system/bin/sh /system/etc/dual-boot.sh
    user root
    group root
    seclabel u:r:su:s0
    disabled
    oneshot

on property:sys.boot_completed=1
    start dual_boot
`;

/** Without it each restart after "Restart to recovery" comes back to this Android. */
const DUAL_BOOT_SCRIPT = `#!/system/bin/sh
# This Android starts from the partition "recovery". "Restart to recovery" leaves a note for the bootloader in "misc",
# which a recovery takes away. Android does not, and every later restart would come here instead of to the other system.
MISC=/dev/block/by-name/misc
case "$(dd if=$MISC bs=32 count=1 2>/dev/null | tr -d '\\0')" in
boot-recovery*) dd if=/dev/zero of=$MISC bs=32 count=1 conv=notrunc 2>/dev/null && sync && log -t dual-boot "the note for the bootloader is gone" ;;
esac
`;

/** LineageOS runs it in an update, so that the files stay. */
const KEEP_SCRIPT = `#!/sbin/sh
#
# ADDOND_VERSION=2
#
# /system/addon.d/60-shared-folders.sh: an update of LineageOS keeps what the Linux beside it needs
#
. /tmp/backuptool.functions
FILES="etc/init/dual-boot.rc etc/dual-boot.sh etc/init/shared-folders.rc etc/shared-folders.sh"
case "$1" in
  backup) for f in $FILES; do backup_file $S/$f; done ;;
  restore) for f in $FILES; do restore_file $S/$f; done ;;
esac
`;

export interface AndroidFile {
    /** Its name in the package. */
    readonly name: string;
    /** Where it goes, below `/system`. */
    readonly path: string;
    readonly mode: string;
    readonly text: string;
}

export const ANDROID_FILES: readonly AndroidFile[] = [
    { name: 'shared-folders.rc', path: 'etc/init/shared-folders.rc', mode: '644', text: SHARE_RC },
    { name: 'shared-folders.sh', path: 'etc/shared-folders.sh', mode: '644', text: SHARE_SCRIPT },
    { name: 'dual-boot.rc', path: 'etc/init/dual-boot.rc', mode: '644', text: DUAL_BOOT_RC },
    { name: 'dual-boot.sh', path: 'etc/dual-boot.sh', mode: '644', text: DUAL_BOOT_SCRIPT },
    { name: '60-shared-folders.sh', path: 'addon.d/60-shared-folders.sh', mode: '755', text: KEEP_SCRIPT },
];

/** What the script says when Android would not run the files. */
export const NO_USERDEBUG = 'phone-bench: this Android is no userdebug build';
const SCRIPT = 'install.sh';
/** The updater unpacks to here; `/tmp` is memory. */
const UNPACKED = '/tmp/phone-bench-shared';

/**
 * Puts the files into the system. All of them lie there under a second name before the first one is replaced: on a
 * full partition nothing changes.
 */
const INSTALL_SCRIPT = `#!/system/bin/sh
# install.sh SYSTEM: puts the files into Android's system, with the labels its security rules want
set -eu
M=/mnt/phone-bench-system
mkdir -p $M; mount -t ext4 -o rw "$1" $M
S=$M/system
new() { ${ANDROID_FILES.map(({ path }) => `echo "$S/${path}.new"`).join('; ')}; }
trap 'rm -f $(new); umount $M' EXIT
[ -f $S/build.prop ]
grep -qxE 'ro[.](system[.])?build[.]type=(userdebug|eng)' $S/build.prop || { echo "ui_print ${NO_USERDEBUG}"; exit 1; }
put() { cp "$1" "$2"; chown 0:0 "$2"; chmod "$3" "$2"; chcon u:object_r:system_file:s0 "$2"; }
${ANDROID_FILES.map(({ name, path, mode }) => `put ${UNPACKED}-${name} "$S/${path}.new" ${mode}`).join('\n')}
sync
${ANDROID_FILES.map(({ path }) => `mv -f "$S/${path}.new" "$S/${path}"`).join('\n')}
sync
`;

/** In the language of the updater, which knows how to reach a partition inside `super`. */
const UPDATER_TEXT = [
    'ui_print("Folders shared with the Linux beside Android");',
    'map_partition("system");',
    ...[SCRIPT, ...ANDROID_FILES.map(({ name }) => name)].map(
        (name) => `package_extract_file("${name}", "${UNPACKED}-${name}");`,
    ),
    `run_program("/system/bin/sh", "${UNPACKED}-${SCRIPT}", "/dev/block/mapper/system") == "0" || abort("The files are not installed.");`,
    'unmap_partition("system");',
    'ui_print("Done.");',
    '',
].join('\n');

/** What the package holds besides the program of the updater. */
export const androidPackage = (): ReadonlyMap<string, string> =>
    new Map([
        [UPDATER_SCRIPT, UPDATER_TEXT],
        [SCRIPT, INSTALL_SCRIPT],
        ...ANDROID_FILES.map(({ name, text }) => [name, text] as const),
    ]);
