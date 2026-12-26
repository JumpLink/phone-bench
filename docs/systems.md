# Systems: which one a phone can get, and how it gets there

Status: active, 2026-12-25.

The bench finds the phone on the cable, looks up which mobile systems support that model, and either
installs one itself or opens the project's own installer. Most of this was written without the
phones: until somebody reports a run, the bench says **Not tested yet**.

The first one is tested: LineageOS 24.0 on the Xiaomi Mi 10T Pro.

## The parts

| Part | Where | Does |
|---|---|---|
| types | `core/src/systems/types.ts` | facts, models, releases, steps, plans, records |
| providers | `core/src/systems/providers/<system>.ts` | one system: its phones, its published index, its steps |
| engine | `match.ts`, `plan.ts`, `evidence.ts`, `report.ts` in `core/src/systems/` | pure rules, tested without a phone |
| host | `host/src/systems/` (`api.ts` is the interface) | reads the phone, downloads, checks, writes |
| frontends | CLI `system-*`, MCP `system_*`, the app | show it and ask |

## Rules

1. **Only an exact match is written to.** The phone is read again after every restart, before the
   next write. Chip names (`sdm845`) name no model. A phone whose bootloader names only its chip, or a
   name two makers use (`apollo`), keeps the model it had before the restart if **all** of this holds:
   - in this run, before the first write, its own system or recovery named the model over adb;
   - the serial is the same, no placeholder, and no other device on the bus has it;
   - it is on the same port;
   - no name it gives now is unknown or belongs only to another model.

   Without that history it stays blocked, and so does a phone with another serial in its bootloader.
   The install screen a system starts from the images of this run (`installScreen`) has its own serial
   and names; there the port, an exact match before the first write and no name of another model decide.
   The rules are `matchAgain` in `match.ts`.
   A step with `until: 'installScreen'` holds back every write until that screen answers: the
   bootloader speaks fastboot too, and `userdata` must not go there.
2. **The bench unlocks nothing.** It reads the lock state. A locked phone gets the words of the
   manufacturer's way, never a command.
3. **The bench writes only the partitions in `WRITABLE_PARTITIONS`.** No bootloader, modem, EFS, persist
   or partition table. The one exception is the order for the recovery in `misc` (see below), which the
   bench makes itself. An official package may write the firmware it ships; a project whose install needs
   more than that stays `guided`.
4. **Every file has a checksum or a signature, over https.** Keys are pinned in `keys.ts`. All
   files are downloaded and checked before the first write.
5. **An install needs its own confirmation**, `INSTALL <system> ON <codename> AT <port> <plan id>`, which only
   the plan prints. A person never types it: the terminal, the MCP client and the app ask one yes/no
   question that names what is lost.
6. **A run that writes is never cut off.** Cancelling works until the first write.
7. **Untested stays untested** until a public report says otherwise. A new provider or a changed
   recipe comes with the source of each step in a comment.
8. **Nothing is sent by itself.** The report is shown in full; the person sends it from the browser.

**What the maker's own system is needed for.** A build for a phone like the Mi 10T brings Android, but not the
firmware of the modem, the bootloader and the other chips. It expects those of one version of the maker, and
that version came onto the phone with the maker's own Android. Nothing of the old system itself is used.

## The way back to the maker's system

`miui` installs the MIUI of Xiaomi again (`providers/miui.ts`; so far the global one of the Mi 10T Pro). Nobody
has to keep the old system: Xiaomi serves the archive, and the bench downloads it when somebody wants to go back.
We do not pass it on.

- **Only what another system replaced is written**: the start images, `super`, `cust` and `userdata`. Xiaomi's own
  script also writes the bootloader and the modem. Those are still on the phone, and rule 3 stays.
- **`boot` is erased first and written last**, as in that script. A run that breaks off ends in the bootloader.
- **Xiaomi gives no checksum**, so the bench pins the SHA-256 of an archive somebody looked into. The MD5 in its
  file name fits too. `data/miui.ts` says how to add one.
- **The bench never locks a bootloader.** A phone locked with a system of another region does not start.

## The backup of what exists only once

Some partitions hold data that no image brings back: the radio data with the IMEI, the calibration of the
sensors, what the factory wrote about this one phone. `system-backup` saves them; `core/src/systems/backup.ts`
has the list for Qualcomm, MediaTek, Samsung, Tensor, Unisoc and Huawei, tried so far on the Mi 10T Pro only.

- **It needs root.** The bench takes a shell that is root (a recovery), `adb root` (rooted debugging of
  LineageOS) or `su`, and gives `adb root` back afterwards. The system of a maker and a bootloader let nobody
  read these partitions.
- **It never writes.** There is no restore command: writing them back wrongly ends the phone's radio. The files
  are plain images for somebody who knows how, and for this one phone only.
- **Each file is compared** with the SHA-256 the phone gives. When it differs three times, the phone writes there
  itself, and the backup says so.
- **What is missing is said.** Empty partitions get no file. A phone can keep its radio data in another place
  than its chip suggests: the Mi 10T Pro has an empty `modemst1` and uses `mdm1m9kefs1` to `3`.
- **An install saves first** when the phone lets it and has no backup yet, before the first write. It is no
  condition: an install does not touch these partitions, and most phones come with the maker's system.
- **It stays private**: `~/.local/share/phone-bench/systems/backups`, readable by its owner only, never part of a
  report.

## The capture for a port

Whoever brings another Android or Linux to a phone needs what the running system knows about it. `system-capture`
saves that under `~/.local/share/phone-bench/systems/captures`. The lists are in `core/src/porting/capture.ts`.

| Part | What is in it |
| --- | --- |
| images | the kernel with `dtbo` and `vbmeta`, the drivers (`vendor`, `odm`, `*_dlkm`), the firmware of the slot in use |
| facts | the running device tree, the kernel's config and log, chips on I2C, SPI and SoundWire with their driver, regulators, sensors, cameras, input, sound |
| `bootloader-log-N.txt` | what a Qualcomm bootloader wrote about its last starts, when the phone has the partition `logfs` and gives root; 0 is the newest |
| `hardware.md` | all of that on one page, made to be shown to others |

- **Capture before you install.** An install replaces the drivers of the maker. `system-install` does not capture
  by itself: it takes minutes and up to a few GB.
- **Without root** there are no images. The bench takes the readable files of `vendor` and `odm` as one tar and the
  facts a shell may read; `missing` names the rest. The system of a maker gives no root, so this is what one gets
  there. Images of its drivers are in the maker's archive.
- **From a download.** `system-capture --from miui` takes the kernel and the drivers out of the archive of that
  system and touches no phone. So the drivers of the maker come back after another system replaced them. It opens
  plain images, `super` (with `simg2img` and `lpunpack`) and the update packages of LineageOS and /e/OS: a
  `payload.bin` (with `xz` and `bzip2`) or the older `.new.dat.br` files (with `brotli`).
- **What mainline knows.** `hardware.md` names the boards of the mainline kernel with the same processor, and for
  each chip the driver there. `same` is the very name, `similar` the same part number under the name of another
  maker: a hint, no promise. `system-hardware` makes the page anew from a stored capture, so an old capture gains
  from a newer table. The table is `core/src/porting/data/mainline.ts`, made by `core/dev/mainline-chips.py` from
  an unpacked source of Linux.
- **Compare two.** `system-compare` shows what a system took from the maker: how many files of `vendor`, `odm` and
  so on are the same, changed or only in one, by purpose. `--area firmware` or `--path camera` names the files. The
  bench reads ext4, EROFS and tar itself (`core/src/porting/files`), without a mount and without root. An EROFS with
  larger clusters, LZMA or Zstandard gives only names and sizes; such files count as `unread`.
- **Take files out.** `system-files --partition modem --path adsp --to firmware` copies single files out of the images,
  above all the firmware the chips load. It reads ext4, EROFS, FAT and tar. The files belong to their makers, so a port
  should take them from the phone of its user and not ship them.
- **Check a boot image before it starts.** `system-boot-check my-boot.img` compares an image you built with the
  capture: is its layout that of the image the phone starts today, is there a device tree, and does it have every label
  the overlay in `dtbo` needs. A bootloader that cannot lay its overlay over the tree goes back to fastboot or stays
  black without a word. Which overlay it takes is `androidboot.dtbo_idx` in the captured kernel command line.
  With `--partition recovery` it compares with the captured recovery and also looks for an AVB footer: the bootloader of
  the Mi 10T Pro refuses an image without one there, also when it is unlocked. An unsigned footer is enough.
  Such an image must also bring its own overlays (`recovery_dtbo`): there the bootloader does not look into the `dtbo`
  partition. The check hints at it, and leaves out one whole tree as the mainline kernel has it, which starts without.
- **A second system in the recovery partition.** `system-boot-for-recovery boot.img --dtbo dtbo.img --to recovery.img`
  makes the boot image of a system start from `recovery`, so a phone holds one system there and one in `boot`. It puts
  the `dtbo` into the image and an unsigned AVB footer behind it; kernel, ramdisk and device trees stay as they are.
  - Only for boot images of version 1 and 2, and for an unlocked phone. Take both files from the same version of one
    system.
  - The footer has to be at the very end of the partition, so the image is as large as that: the bench takes the size
    from the newest capture that has a recovery, or from `--capture` or `--size`.
  - It only writes a new file. Flash it with the usual tools. It takes the place of the recovery, so keep the image of
    that; an update of a system can write its own recovery over it.
  - The Mi 10T Pro runs that way with Atoll in `boot` and LineageOS in `recovery`, with an image made by hand. An image
    of this command is, but for the name of the tool in the footer, the same as that of `mkbootimg` and `avbtool`.
- **Start it once.** `system-try my-boot.img` does the steps by hand for you: the check above, one question, the
  restart into the bootloader, `fastboot boot`, and a watch over the USB port of the phone (60 s, `--seconds`). It
  needs a capture of this model, compares the product again in the bootloader and refuses a locked one. The bench
  writes nothing to the phone; the image can.
  - `refused`: the bootloader said no or was back within 15 s. `runs`: something of the image is on the bus, and `usb`
    has its ids. `came back`: the phone left the image by itself, into Android or later into the bootloader.
    `silent`: nothing is on the bus, so only the screen can tell.
  - An Android that runs another kernel than before counts as `runs`. With the same kernel the bench cannot
    tell it from the installed system and says `came back`.
  - **The kept log.** When Android is back in time and gives root, the bench fetches `console-ramoops` and
    `dmesg-ramoops` from `/sys/fs/pstore`; `system-try --log` does only that, later. It is there only when both
    kernels use the same memory for it, so none is normal. A log of the installed system's own kernel is marked
    as such. `pmsg-ramoops` is left out: it is the log of the apps.
  - **The log of the bootloader.** Many Qualcomm phones keep `UefiLog0.txt` to `UefiLog4.txt` in the partition `logfs`.
    The bench copies them with the kept log, over adb with root, and says why the bootloader refused an image. A
    phone that stays in fastboot must start its Android first; then `system-try --log` reads them. After a try only the
    three newest starts count. `system-capture` keeps the logs too, also with `--ssh` as root. The serial number, the
    number of the chip and tokens are taken out before a log is stored. `OK_NOT_SIGNED` and `Public key used to sign data
    rejected` stand in every log of an unlocked phone, so they are no reason. `Device Tree blob not found` is one.
  - The record and the logs are in `~/.local/share/phone-bench/systems/tries/<id>`, for their owner only. Serial
    numbers are taken out before a log is stored.
- **With root it also runs `system-backup`** when there is none of this phone: the calibration is the half of a
  driver that no other phone has.
- **A chip without a driver** is often a part of another variant. The device tree lists all variants, so
  `chips.txt` and the kernel log say what is really in the phone.
- **No data of the person.** The lists name what is read. User data, keys and memory dumps are not on them. The
  serial and the numbers of the chips are taken out of the facts and the device tree, not out of the images. The
  person's headset, keyboard and mouse are left out: their names can hold the name of the person.
- **Do not publish the images.** They belong to their makers.

Tried on the Mi 10T Pro with LineageOS, with root and without it. The system of a maker may let a shell read less.

### A phone that runs Linux

`system-capture --ssh HOST` captures it over SSH; HOST is what `ssh` takes. The questions are in
`core/src/porting/linux-facts.ts`. So far only a simulated phone has answered them.

- **Only facts, and only reading.** The device tree, the kernel's config and log, chips and platform devices with their
  driver, drivers that wait, remote processors, screens, sound, power, temperatures, cameras. No images and no files
  of the person. `system-hardware` makes its page from them.
- **Root sees more.** A normal user gets what it may read, and `missing` names the rest: usually the list of the drivers
  that wait, often the kernel's log.
- **The SSH is that of the other Linux commands**: a key and no password, no forwarding, a `known_hosts` of the bench. A
  host the bench does not know is refused over MCP.
- **The codename** comes from the device tree (`xiaomi,apollo` is the `apollon`). Where the overlay of a Qualcomm
  bootloader put the name of a reference board there (`qcom,kona-mtp`), it comes from `model`, when that names the maker
  and the phone. The bench does not guess: a board it
  does not know needs `--codename`.
- **Names are private too.** Besides what is taken out of a capture of Android, the names of the users and the host, IP
  addresses, UUIDs and the names of USB devices go before a file is stored. A name that is also a common word or a
  word of the model stays, or the facts would lose their sense.

### How far a port is

`system-port-state` compares the newest capture of Linux with the newest one of Android of the same model. Android is
the proof: a chip counts when a driver took it there.

| State | What it means |
| --- | --- |
| driven | a driver of Linux took it. Nobody tried whether it works |
| no driver | it is in the device tree, but no driver took it |
| disabled | it is in the device tree, but it or its bus is switched off |
| absent | the place of the chip is known, and the device tree of Linux has nothing there or by that name |
| unsure | `why` says the reason; it does not count as missing |

- **The place first, then the name.** Two trees name a chip differently, but its wiring is the same: the address of the
  bus controller in memory and the address on the bus. Without a match there, a name must fit exactly one chip.
- **Not judged:** the panel, the cameras and the sensors behind a processor of their own, unless Linux lists the
  sensor by name. Android does not say where they are. The parts inside the processor are not compared at all.
- **What failed** comes from the capture of Linux: drivers that wait, firmware that did not load, remote processors that
  do not run. A list nobody could read is shown as not known, not as empty.

## A run on this computer

- **Finding phones.** sysfs says which device has an adb or a fastboot interface, so `adb` runs only
  when there is one. The bench ends an adb server it started itself, unless some device is leased.
  Two phones with the same serial are addressed by their port.
- **One socket, two names.** A USB 3 port is on two buses. The run follows the phone to the `peer`
  port, where its bootloader may show up.
- **Leases.** A run holds the lease of the codename and one of the port (`usb-1-2_3`). While the
  second is held, `system-phones` lists the phone but asks it nothing.
- **Before each write** the phone is read again: port, serial, model, lock state, battery. Another
  serial ends the run.
- **The start.** The steps of a provider begin in the bootloader. For a phone that runs its system or
  recovery the plan has the restart as a step of its own. The person only starts Android with USB
  debugging allowed, which is also where the bench recognises the phone.
- **Restarts** count when the phone left the bus and came back with a new address: 90 s for the
  bootloader, 5 min for the recovery, 20 min for a person. After the restart into the system the
  bench watches 20 s for a fall back into the bootloader. It cannot see whether the system starts.
- **Sideload.** adb often loses the recovery at 47% although the install worked. That counts as done
  only when the log of the recovery says status 0. Else the step fails and tells the person to read
  the screen.
- **Without a hand on the phone.** On the phones in `HANDS_FREE` (`providers/lineageos.ts`; so far the
  Mi 10T Pro) the bench erases `userdata` and `metadata` itself and writes an order into `misc`: wait for
  one package, install it, restart (`bootloader-message.ts`). The phone then starts its recovery until the
  order is done, so a lost cable does not lead back to the old system. The recovery restarts after a failure
  too, and its log cannot be read. It waits 5 minutes for the package and then starts the old system. The bench therefore watches 90 s whether the phone falls back into its
  bootloader or recovery. A phone may join the list when it has no slots, its fstab marks both partitions as
  `formattable`, and its bootloader writes `misc`.
- **The firmware question** goes away when the phone runs its maker's own Android in the needed version. So
  far the bench sees that on Xiaomi phones only (`makerSystem`).
- **Before the first write** a refusal or a cancel throws and leaves no record. Later every failure
  is in the record. Until then the bench also refuses a phone that runs from another slot than the plan
  was made for, and one whose serial number changed with the restart into the bootloader: that may be a
  second phone of the same model. Whoever has the right one starts the install from the bootloader.
- **Steps for a person** end with "done" or with "it did not work" (`stop` at the terminal and in
  `system_continue`). Ctrl+D and a closed terminal never count as "done".
- **Model numbers.** One codename can stand for phones with different firmware. The plan names the model
  numbers of the guide unless the phone has shown one of them.

## A zip with nobody at the phone

A recovery takes a file only after somebody chose "Apply from ADB" on its screen. `system-zip` goes another way, and an
install uses the same one for its steps in the recovery.

1. **The image.** The bench takes the recovery of the installed system and puts a second archive behind its ramdisk
   (`core/src/porting/open-recovery.ts`). The kernel unpacks both, and the later file wins. It holds `prop.default` with
   `ro.debuggable=1` and `adb_keys` with the public key of this computer, and no other. `ro.adb.secure` stays 1, so only
   this computer gets in, and it gets root.
2. **The start.** `fastboot boot` starts it from memory. Nothing is written; the next restart brings the closed recovery
   back. The fastboot of a recovery cannot do that, so the bench goes on to the bootloader first.
3. **The run.** The zip goes to `/tmp`, which is memory, and its SHA-256 is compared there. Then its own
   `update-binary` runs as the recovery would run it. Only exit status 0 is success. After a failure the phone stays in
   the recovery.

- **The signature.** The recovery checks the signature of a package before it runs it. This way skips that. In an install
  the bench has checked the file itself (rule 4), and the record says so. For a file of your own give `--sha256`; without
  it the question says that nothing vouches for the file.
- **What a zip erases** nobody can know for sure before it runs. The question shows the lines of its script that speak of
  erasing.
- **What stays closed**, with a sentence that says why: boot images of version 3 and 4, a ramdisk that is not gzip, a
  `prop.default` without `ro.debuggable` or with adb open for everybody, another layout or signature than that of AOSP, a
  zip without an `update-binary` (those with a `payload.bin`), a file larger than the free memory, a locked bootloader.
- **In an install** the steps by hand in the recovery go away (`opened` in `types.ts`) when the release brings a recovery
  the bench can open, the package has an `update-binary`, and the table of the recovery marks the data as `formattable`:
  then the bench erases it with fastboot. When any of that is missing or the recovery does not start, the person gets the
  steps as before, and the record says why. The phones in `HANDS_FREE` keep their own way, which needs no hand either and
  leaves the signature check to the recovery.
- **Tried on one phone model**: the way itself, by a script, on the Mi 10T Pro with the recovery of LineageOS 24.0 (boot
  image version 2). The same steps in the bench have run against a fake phone only, and no install with steps by hand has
  used them on a phone yet.

## Folders two systems share

A phone can hold Linux in `boot` and Android in `recovery`, each with its own data. `system-shared-folders` chooses the
folders both show as their own.

- **The contract** between the two systems is an ext4 partition with the GPT name `shared` on the disk of the phone. Its
  file `shared-folders` (owner 1023:1023, mode 0644) has one name per line: `pictures` (with the folder of the camera),
  `videos`, `music`, `downloads`, `documents`. Each system reads only this file, at its start. The Linux side is in Atoll.
- **The partition is not encrypted**, the data of Android is. So `documents` is a choice and not the default, and the
  question says it.
- **A folder that is taken out** keeps its files on the partition. Nothing moves back.
- **The Android side** is five files in its system partition (`core/src/systems/shared-android.ts`): the start file and
  script for the folders, the same for a note in `misc` that would otherwise send every restart after "Restart to
  recovery" back to this Android, and a script by which LineageOS keeps all of them in an update.
- **The way there** is the opened recovery from above. The system partition lies inside `super`, and the
  `update-binary` of the installed Android knows how to map it; that is why the bench asks for its zip. It installs all
  files or none.
- **Only root reaches the partition itself** in Android (`/mnt/phone-bench`). Apps get at the files through the media
  storage, which asks for its permission.
- **The partition** comes from `system-shared-partition --size 20G`, and goes with `--undo`: [how it does that](shared-partition.md).
  This has run on a simulated phone only. On the Mi 10T Pro a person made it by hand.
- **It refuses**, before it changes anything: no partition `shared`; a `vbmeta` that still checks the system (flags other
  than 3); a kernel without `sdcardfs`, which shows the files to the apps with the right owner; an Android that is no
  userdebug build and would not run the scripts. The builds of LineageOS are userdebug.
- **Tried on one phone model**: the files, their install by a script and the reading of the state on the Mi 10T Pro with
  LineageOS 24; a photo taken in Android shows up in Linux. The change by the command itself has run on a simulated phone
  only.
- **In the app** the row "Shared folders" of an unlocked phone leads to the same choice, and to the partition.

## An update of the second Android

Android in `recovery` beside a Linux in `boot` has no recovery left, so it cannot install its updates.
`system-update-android` runs the zip in the opened recovery, which starts from memory.

1. **Before the question** the bench reads the install script of the zip (`core/src/systems/update-script.ts`) and lists what
   it writes. It knows the calls the script of LineageOS uses and refuses any other one. Allowed are `super`, `boot`, `dtbo`,
   `recovery` and `vbmeta*`; a zip that writes the bootloader, the modem or the data is refused.
   This is what the script says. The program that runs it comes from the zip too, so only the checksum of the project
   (`--sha256`) says that both are the real ones.
2. **Before the first change** it saves `boot` of the phone on this computer (`start-images` beside the backups), checks that
   a Linux is in there and an Android in `recovery`, that the new Android is not older, and makes the new image for
   `recovery` out of the `boot.img` and `dtbo.img` of the zip, as `system-boot-for-recovery` does.
3. **The zip runs.** It writes `boot` and `recovery` as on a phone with one system.
4. **Both images go back**, the Linux first, and are read back from the storage; each is tried three times. When the zip
   failed, the old Android image goes back instead of the new one, so that the update can run again.

- **When the run breaks off** the phone stays in its recovery, and the error names the saved image. `--boot` with that
  file finishes the work, also when `boot` and `recovery` hold what the zip put there.
- **How it tells the systems apart**: only images of Android have `androidboot.` in their command line, and only a
  recovery has the program for one in its ramdisk.
- **Tried on one phone model**: the way itself, by a script, on the Mi 10T Pro with LineageOS 24. The command itself has run on
  a simulated phone only.

## Tested list

`core/src/systems/tested.ts` holds the reports: one entry per run, with the issue it comes from. The
report ends with a JSON line that has the fields of an entry.

## Adding a system

1. Write the provider and register it in `providers/index.ts`.
2. Name the phones by their Android codename; put the project's other names into `aliases`.
3. Take the steps from the project's guide and name it in the comment.
4. Add a test with a cut-down copy of the real index.

The phones of LineageOS, /e/OS and Ubuntu Touch are generated: `packages/core/dev/systems-phones.py`
says what it reads. It gives a phone a recipe only when it knows every field of the source.

## What rule 3 means for sideloading

A package installed from the recovery writes by itself. It may write the modem and bootloader firmware it
ships when all of this is true:

- the project gives this package to every user of the phone, to be sideloaded;
- the bench checks its SHA-256, and the recovery its signature, unless the bench runs the package itself;
- the plan asks for the Android version the project requires, when it names one, and warns that the package
  writes firmware for exactly this model and must not be interrupted.

LineageOS marks these phones with `ships_fw`. Guided stay the phones whose guide copies firmware between
the slots (`ab_copy_partitions`), and everything that changes the partition table, such as most VibeOS
images.

[Installers of other projects](reference-projects.md) lists what we compared this with.
