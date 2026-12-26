# The commands for phones and their systems

The bench reads the phone on the cable, lists the mobile systems that support it and installs one on
request. An install **erases the phone**. The rules are in [systems.md](systems.md).

| command | MCP tool | what it does |
|---|---|---|
| `system-phones` | `system_phones` | the phones on the cable: USB port, model, lock state and what stands in the way |
| `system-backup` | `system_backup` | saves what exists only in this phone (IMEI, calibration) on this computer; reads the phone, needs root |
| `system-capture` | `system_capture` | saves the drivers, firmware and hardware facts for a port to this phone; reads the phone, best with root. `--from miui` takes the drivers out of a download instead, `--ssh HOST` (MCP: `ssh`) the facts of a phone that runs Linux |
| `system-hardware` | `system_hardware` | shows the chips of a captured phone, and which of them the mainline Linux kernel knows |
| `system-files` | `system_files` | lists the files in the drivers and firmware of a capture and copies them out, for example the firmware a chip loads |
| `system-boot-check` | `system_boot_check` | says whether this phone would start a boot image you built, before you try it; `--partition recovery` for one that goes into the recovery |
| `system-try <image>` | `system_try` | starts that image once from memory, watches the USB port and says what happened; asks first. `--log` (MCP: `log`) only fetches the logs the last kernel and the bootloader kept |
| `system-boot-for-recovery <boot>` | `system_boot_for_recovery` | makes an image for the recovery partition out of the boot image and the `dtbo` of a system, for a second system on the phone; only writes a file |
| `system-zip <file>` | `system_zip` | installs a zip for the recovery with nobody at the phone: starts the recovery of the phone from memory, open for this computer only, and runs the zip there as root; asks first |
| `system-shared-folders` | `system_shared_folders`, `system_share_folders` | shows which folders the two systems of a phone share; with `--folders` it writes a new choice and with `--rom` also what Android needs for it; a change asks first |
| `system-shared-partition` | `system_shared_partition`, `system_change_shared_partition` | shows whether the phone has room for the partition of the shared folders; `--size 20G` makes it out of the end of Linux, `--undo` takes it away with its files; a change asks first |
| `system-update-android <file>` | `system_update_android` | updates the Android of a phone with a Linux in `boot` and Android in `recovery`, and puts both start images back; asks first |
| `system-port-state [linux] [android]` | `system_port_state` | says how far a port of Linux is: what it does with every chip a capture of Android proves, and what failed |
| `system-compare` | `system_compare` | shows which drivers differ between two captures, for example the maker's system and LineageOS |
| `system-offers [codename]` | `system_offers` | the systems for the phone or a codename, each with its releases and whether anybody saw it work |
| `system-plan <system>` | `system_plan` | the steps, what is erased, the warnings and the confirmation |
| `system-install <system>` | `system_install` | downloads and checks all files, then writes; `--dry-run` (MCP: `dry_run`) prints the plan only |
| | `system_job` | the progress and the record of an install, a zip, an update of the second Android or a change of the shared folders started over MCP |
| | `system_continue` | tells that job that the person did the step it waits at, or with `stop` that it ends there |
| `system-report [record]` | `system_report` | the report of an install and the address to send it from; sends nothing |

```
phone-bench system-phones
phone-bench system-offers
phone-bench system-install nura --dry-run
phone-bench system-install nura --confirm 'INSTALL nura ON fajita AT 1-2 0123456789'
phone-bench system-report --outcome worked --works wifi,touch --broken camera --comment '...'
```

- `--port` chooses the phone when several are attached; `--release-version`, `--channel` and
  `--variant` choose another release than the first one. `--json` prints the record.
- Without `--confirm` the install shows its steps at a terminal, says what will be lost and asks y/N. Over
  MCP the same question goes to the person when the client can show one. The bootloader must be unlocked already: no
  install unlocks one. For the Mi 10T Pro `xiaomi unlock` does, and erases the phone.
- `system-try` needs a capture of the phone, an unlocked bootloader and one yes. The bench writes nothing to the
  phone, but the image runs with full rights and can erase it. `--seconds` says how long to watch (60).
- `system-zip` needs an unlocked bootloader and the recovery image of the installed system: the newest capture of the
  phone has it, or `--recovery FILE`. The recovery does not check the signature of the zip on this way. `--sha256` takes
  the checksum the project of the file names; without it the question says that nothing vouches for the file. `--stay`
  leaves the phone in the recovery, and the next `system-zip` goes on there at once.
- `system-shared-folders` without `--folders` only reads, from Android with "Rooted debugging" or from an open recovery.
  `--folders pictures,videos,music,downloads` is the whole new choice, `none` shares nothing. The first time Android also
  needs `--rom FILE`, the zip of the installed LineageOS; its recovery is taken from there too, else from `--recovery`
  or the newest capture. The partition `shared` has to be there already.
- `system-shared-partition` reads the partition table and the size of Linux, from Android with "Rooted debugging" or from an
  open recovery. It names the largest size that leaves Linux 4 GiB free; there is no default. `--size` and `--undo` write the
  partition table, only on models where a person has tried it, with 50 % battery and the recovery from the newest capture
  or `--recovery FILE`. `--dry-run` with `--size` or `--undo` only shows the plan, without a recovery image;
  look at that first. When a run fails, read its error to the end before you restart the phone.
- `system-update-android` takes the zip of LineageOS for the phone, and `--sha256` with the checksum its project names.
  `--boot FILE` is only for an update that broke off: the error names the saved image.
- `system-capture --ssh` logs in with your key and changes nothing. The first contact stores the host key of the phone
  for the bench; after a reinstall `--accept-new-host-key` takes the new one. Over MCP a host the bench does not know
  is refused, so run it once at a terminal. `--codename` names a phone whose device tree the bench does not know.
- Ctrl+C stops a run until the first write. After that it goes on to its end. At a step for a person
  Enter means "done", and `stop` ends the install there.
- It needs `fastboot` and `adb`, and for some systems `gpgv`, `ssh-keygen`, `xz`, `zstd` or `tar`.
- Downloads stay in `~/.cache/phone-bench/systems` (up to 12 GB, the oldest go first). The directory
  can be deleted whenever no install runs. The records are in `~/.local/share/phone-bench/systems`.
- `system-report --open` opens the address in the browser. The report is sent only there, by you.

## The exit codes

| code | meaning |
|---|---|
| `0` | the run did what it was asked to do |
| `1` | the run failed or only read: a device that is not there, a watch that timed out |
| `2` | the run was refused: a guard said no, or the command line was wrong |
| `75` | the device is leased by another run |
