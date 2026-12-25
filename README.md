# phone-bench

Devices on the bench, driven over the WebUSB API.

`phone-bench` talks to an iPhone in DFU mode, to its bootrom exploits and
to the openiBoot console it ends up in — all of it from one command line,
all of it over the WebUSB API, and all of it in GJS.

The scope is the Apple A4 (the iPhone 4, chip `CPID:8930`): the SHAtter
bootrom exploit, the loadibec boot chain that carries it into openiBoot, and
the openiBoot console (OiBC) that is the way to a Linux kernel.

## The commands

| command | what it does |
|---|---|
| `phone-bench apple-status` | lists Apple devices on USB with their mode, exploit and next step; nothing is sent |
| `phone-bench apple-dfu-enter` | shows the button steps and waits until a device is in DFU mode |
| `phone-bench apple-watch --until dfu` | follows USB and prints every change, with a timestamp |
| `phone-bench apple-fetch` | fetches the payloads into the library |
| `phone-bench apple-pwn [--dry-run]` | runs the bootrom exploit that fits the chip: SHAtter on the A4, limera1n on the chips before it |
| `phone-bench apple-boot [--stage <stage>]` | runs the boot chain, up to a stage |
| `phone-bench apple-oib --send <file@addr> --command <text> --jump <addr>` | drives the openiBoot console: files, commands, jump |
| `phone-bench apple-linux --cmd "busybox free"` | runs commands in the Linux shell on the phone over TCP |
| `phone-bench apple-screenshot --output screen.png` | saves the phone's display as a PNG, over that shell |
| `phone-bench apple-key power volup` | presses the phone's buttons through evdev |
| `phone-bench apple-kexec --zimage z --dtb d` | boots a new kernel from the running Linux, without DFU |
| `phone-bench apple-tools --from <dir>` | copies the bring-up tools to the phone's /tmp |
| `phone-bench buttons dfu` | sends a command to the Pico button box |
| `phone-bench camera --list` / `camera --size 1280x720` | lists the webcams, or grabs a frame as a PNG |

`apple-pwn` is the one command that runs code on the phone (through the
exploit). It writes SecureROM RAM only: a reboot leaves pwned DFU and iOS
starts as before. `--dry-run` builds the payload without opening USB, and
every stage is also checked against its pinned size and SHA-256 first.

### The exit codes

| code | meaning |
|---|---|
| `0` | the run did what it was asked to do |
| `1` | the run failed or only read: a device that is not there, a watch that timed out |
| `2` | the run was refused: a guard said no, or the command line was wrong |
| `75` | the device is leased by another run |

### The boot stages

`apple-boot --stage <stage>` runs the chain up to a stage (`auto` starts at
`ibss_dfu`):

| stage | what it does |
|---|---|
| `ibss_dfu` | Apple's own iBSS DFU image |
| `ibss` | `ibss_dfu` first, then syringe's patched iBSS and the iBoot command `go` |
| `payload` | the openiBoot image, then `go jump 0x41000000` |

The chain starts from pwned DFU (or iBSS in recovery mode for the later
stages). `apple-pwn` is what gets a plain SecureROM device there.

## Linux phones: backup and restore

`linux-snapshot`, `linux-restore` and `linux-keyring` back up and restore a Debian-based Linux
phone over SSH (key auth). The MCP tools `linux_snapshot`, `linux_restore` and `linux_keyring` do
the same; the first two are background jobs. Every step holds the lease named by `--device`, and
`--dry-run` prints the plan.

The MCP tools take only the device name. The phone's host and password files come from
`~/.config/phone-bench/linux-phones.json`, a file of yours that nobody else may change. An agent can
then neither name another host nor send another file there as a password:

```json
{"fajita": {"host": "user@phone.local", "sudo_password_file": "/abs/path/pw",
            "old_password_file": "/abs/path/old-pw", "new_password_file": "/abs/path/new-pw"}}
```

Only `host` is required; `host_key_fingerprint` is the key a new phone may show, `sudo_password_file` falls back to `$SUDO_PW_FILE`, and `linux_keyring`
needs `old_password_file`.

```
phone-bench linux-snapshot --host user@phone.local --device fajita /abs/path/new-snapshot
phone-bench linux-restore  --host user@phone.local --device fajita /abs/path/new-snapshot
phone-bench linux-keyring  --host user@phone.local --device fajita --old-password-file FILE
```

- The sudo password is read from a file of mode 600 that holds one line (`--sudo-password-file` or
  `$SUDO_PW_FILE`) and goes to sudo's stdin only.
- The phone's SSH host key is stored on first contact in `~/.config/phone-bench/known_hosts.d/<device>`,
  under the name `phone-bench-<device>`. A changed key is refused. After a reinstall, read the new
  fingerprint on the phone (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`) and pass
  `--accept-new-host-key --host-key-fingerprint SHA256:...` once. The new key is checked in a scratch
  file first; on a mismatch the stored one stays. The MCP tools trust no key on first contact: a phone
  they do not know yet needs `"host_key_fingerprint": "SHA256:..."` in its `linux-phones.json`
  entry and `accept_new_host_key`. The caller never names the key, and a mismatch does not tell it
  which key the phone shows. A restore adds the host keys it puts back, so
  the phone is still known after sshd restarts.
- A snapshot is a new directory: `home.tar` (without caches, npm, user Flatpaks and the trash),
  `system.tar`, `packages.json` (each package from outside apt with its source), `flatpaks.json`,
  `units.txt`, `counts.txt`, `snapshot.json` and `MANIFEST.sha256`. It holds private data.
- A restore must be confirmed with `RESTORE <device> <manifest id>`: `--dry-run` (MCP: `dry_run`)
  prints it, and the real run takes it as `--confirm` (MCP: `confirm`) or asks for it at a terminal.
  Another snapshot or another phone needs another confirmation.
- A restore checks the manifest, keeps the phone awake, puts the files, packages, Flatpaks and user
  units back and compares the file counts. `login.keyring` lands as `atollrestored.keyring`.
- `linux-keyring` gives that copy the new password through the running keyring daemon, then replaces
  `login.keyring`. Log in on the phone first.
- `--sources FILE` adds sources for packages from outside apt:
  `{"name": {"type": "github-release", "repo": "...", "asset": "..._{version}_{arch}.deb"}}` or
  `{"type": "url", "url": "..."}`, each with an optional `sha256`. A deb is installed only when a
  pinned `sha256` or one the source publishes (`FILE.sha256` or `SHA256SUMS`) matches, and a plain
  `http://` URL needs a pinned one; a redirect from https to http is refused. An entry in `--sources`
  wins over the source the snapshot recorded. `--allow-unverified-packages` installs a deb without
  any checksum and reports it; the MCP tools have no such switch.

## Systems for a phone: find and install one

The bench reads the phone on the cable, lists the mobile systems that support it and installs one on
request. An install **erases the phone**. The rules are in [docs/systems.md](docs/systems.md).

| command | MCP tool | what it does |
|---|---|---|
| `system-phones` | `system_phones` | the phones on the cable: USB port, model, lock state and what stands in the way |
| `system-backup` | `system_backup` | saves what exists only in this phone (IMEI, calibration) on this computer; reads the phone, needs root |
| `system-capture` | `system_capture` | saves the drivers, firmware and hardware facts for a port to this phone; reads the phone, best with root. `--from miui` takes the drivers out of a download instead, `--ssh HOST` (MCP: `ssh`) the facts of a phone that runs Linux |
| `system-hardware` | `system_hardware` | shows the chips of a captured phone, and which of them the mainline Linux kernel knows |
| `system-files` | `system_files` | lists the files in the drivers and firmware of a capture and copies them out, for example the firmware a chip loads |
| `system-boot-check` | `system_boot_check` | says whether this phone would start a boot image you built, before you try it |
| `system-try <image>` | `system_try` | starts that image once from memory, watches the USB port and says what happened; asks first. `--log` (MCP: `log`) only fetches the log the last kernel kept |
| `system-port-state [linux] [android]` | `system_port_state` | says how far a port of Linux is: what it does with every chip a capture of Android proves, and what failed |
| `system-compare` | `system_compare` | shows which drivers differ between two captures, for example the maker's system and LineageOS |
| `system-offers [codename]` | `system_offers` | the systems for the phone or a codename, each with its releases and whether anybody saw it work |
| `system-plan <system>` | `system_plan` | the steps, what is erased, the warnings and the confirmation |
| `system-install <system>` | `system_install` | downloads and checks all files, then writes; `--dry-run` (MCP: `dry_run`) prints the plan only |
| | `system_job` | the progress and the record of an install started over MCP |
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
- `system-capture --ssh` logs in with your key and changes nothing. The first contact stores the host key of the phone
  for the bench; after a reinstall `--accept-new-host-key` takes the new one. Over MCP a host the bench does not know
  is refused, so run it once at a terminal. `--codename` names a phone whose device tree the bench does not know.
- Ctrl+C stops a run until the first write. After that it goes on to its end. At a step for a person
  Enter means "done", and `stop` ends the install there.
- It needs `fastboot` and `adb`, and for some systems `gpgv`, `ssh-keygen`, `xz`, `zstd` or `tar`.
- Downloads stay in `~/.cache/phone-bench/systems` (up to 12 GB, the oldest go first). The directory
  can be deleted whenever no install runs. The records are in `~/.local/share/phone-bench/systems`.
- `system-report --open` opens the address in the browser. The report is sent only there, by you.

## HTC One M7 (m7ul)

The MCP tools drive the phone on mainline Linux. Each one that changes something holds the `m7` lease.

| tool | what it does |
|---|---|
| `m7_status` | the USB state (`linux`, `fastboot`, `qdl` or `absent`), the lease and the NFS export |
| `m7_console` | one shell command as root on the USB console, with its output and exit code |
| `m7_restart` | `crash`, `bootloader` or `fastboot_reboot`; follows the USB state and reports every change |
| `m7_pstore` | a hash-checked copy of the last crashed boot |
| `m7_netroot` | starts, stops or reports the NFS export of the network root |
| `m7_flash_boot` | `fastboot flash boot` and nothing else, on a phone that answers `product: m7_ul` |

`M7_REPO` names the linux-m7 checkout that has `tools/m7/netroot/export.sh`; there is no default.

A clean reboot from Linux lands in Qualcomm's QDL loader (`05c6:9008`), never in Linux again, while
the kernel's restart after a panic boots Linux every time. So the restart is a crash, and it leaves
the boot in the pstore. QDL looks the same for every Qualcomm phone, so it is only reported.

The host's ModemManager opens every new `ttyACM*` for ~30 s. `m7_console` waits up to 45 s for the
port; a udev rule with `ID_MM_DEVICE_IGNORE` for `0525:a4a7` ends the wait. A cold start needs a
hand: hold Power ~15 s until the phone is off, then again for a few seconds.

## The layout

```
packages/core    the protocols, as pure TypeScript
packages/host    the machine: USB, files, network, the payload library
packages/cli     the command line
```

**`packages/core`** holds everything that has to be byte-exact: the DFU
class requests, the bootrom exploits, the boot chain, the openiBoot console
protocol, and the pins (the size and the SHA-256) of every payload. It has
no `gi://` import and no `node:` import — the device is a parameter, not a
global. That is what lets the protocols be tested against a mock device.

**`packages/host`** holds everything that touches the machine: the USB
enumeration (through `@gjsify/webusb`), the payload library under
`$XDG_DATA_HOME/phone-bench/apple`, the HTTP client (libsoup — GJS has no
`fetch`), and the readers for the ZIP, tar and gzip archives the payloads
come in.

**`packages/cli`** is the command line: the reading of the arguments, the
commands and the MCP tools. The commands themselves are thin — they hand
the work to the core and the host.

## The library

The payloads live in the XDG data directory, each in a directory that is
named after its SHA-256:

```
$XDG_DATA_HOME/phone-bench/apple/images/<sha16>/iBSS.n90ap.RELEASE.dfu
$XDG_DATA_HOME/phone-bench/apple/payloads/syringe/<sha16>/ibss.bin
$XDG_DATA_HOME/phone-bench/apple/payloads/shatter/<sha16>/SHAtter-shellcode.bin
$XDG_DATA_HOME/phone-bench/apple/payloads/limera1n/<sha16>/limera1n-shellcode.bin
$XDG_DATA_HOME/phone-bench/apple/payloads/openiboot-prebuilt/<sha16>/iphone_4_openiboot.bin
```

The name of the directory is the promise about the content: a payload in a
directory named after its hash cannot have been swapped. The pin is checked
again on every load, so a file that was damaged on disk is refused rather
than sent to the device.

`phone-bench apple-fetch` fills the library. The payloads come from pinned
places: Apple's own IPSW (read apart with HTTP range requests — the archive
is 590 MiB and the member is 154 KiB), syringe and ipwndfu at fixed commits,
and the openiBoot tarball.

## Building and testing

```
npm install
npm run build      # the library, the types and the bundle
npm run check      # the type check of every package
npm run test       # the tests of every package
```

The tests run in GJS, with the mocked devices of the core package: no
hardware is needed, and no test writes to a device.

## The vendored `@gjsify/webusb`

`@gjsify/webusb` is the only dependency that is not on npm yet, so it is
vendored into `packages/host/vendor/webusb` and referenced with a `file:`
dependency. Everything else (`@gjsify/cli`, `@gjsify/fs`, `@gjsify/unit`,
…) comes from npm.

The vendored copy needs the native backend — the `webusb-native` library
with its GObject introspection typelib — at run time. It is vendored in
`packages/host/vendor/webusb-native`; build it once with
`packages/host/vendor/build-native.sh` (meson, a C compiler, glib2 and
gobject-introspection development files). The launcher in
`packages/cli/bin/phone-bench` finds the build; `PHONE_BENCH_WEBUSB` says
where it is when it lives somewhere else.

## The hardware

`apple-pwn` is the only command that runs code on the phone, through the
bootrom exploit; it writes SecureROM RAM only. The refusal of a wrong chip
or an already-pwned device happens before the first byte goes out. Every
other write goes to the library or to the phone's RAM over the console.

The device has to be in **plain SecureROM DFU mode** for the exploit
(`05ac:1227`). The chain ends in the openiBoot console (`0525:1280`), and
that is where `apple-oib` runs.

## Licence

AGPL-3.0-or-later. See [LICENSE](LICENSE).
