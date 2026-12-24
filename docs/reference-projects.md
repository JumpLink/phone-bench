# Installers and flashing tools of other projects

Status: 2026-12-24. Licences and links were checked that day at the linked source unless a line says
otherwise. Facts from these projects (partitions, versions, checksums) are used with the source named;
text and code are not copied.

## Installers

| Project | Licence | Learn from it | The bench differs |
|---|---|---|---|
| [UBports Installer](https://github.com/ubports/ubports-installer) | GPL-3.0 | One file per phone, a fallback in words for each step a person may have to do | Fewer actions, only listed partitions; no unlocking |
| [OpenAndroidInstaller](https://github.com/openandroidinstaller-dev/openandroidinstaller) | GPL-3.0 | Configs with `supported_device_codes` and the Android version a phone needs first | The recovery of the system instead of TWRP; no copying of firmware between slots |
| [GrapheneOS web installer](https://grapheneos.org/install/web) | MIT ([site](https://github.com/GrapheneOS/grapheneos.org), [fastboot.js](https://github.com/GrapheneOS/fastboot.js)) | Fastboot over WebUSB, from download to locked bootloader in one page | We only link to it: it writes the bootloader and locks again |
| [Android Flash Tool](https://source.android.com/docs/setup/test/flash) | not found | Google's own WebUSB way back to stock on Pixel phones | Not used; a good link for the way back |
| Denial `flash.sh`, made by [`image/build`](https://github.com/denialwm/phonewave/blob/main/image/build) | MIT | Waits for `getvar denial-install`, then picks the partition `denial` or `userdata` | We also write the boot images, and never `denial` |
| [Cheip OS installer](https://github.com/cheipstudio-cmyk/cheip-os/tree/main/site) | GPL-3.0 | An image in chunks, each with a SHA-256, written to a memory card from the browser | We link to it |
| [pmbootstrap](https://gitlab.nura.eco/nura/pmbootstrap) | GPL-3.0 | The flash method and partitions come from the package of the phone (`deviceinfo_flash_*`) | We need a recipe that also says what to erase, so most phones stay guided |
| [CalyxOS device-flasher](https://github.com/CalyxOS/device-flasher) | Apache-2.0 | One program without other tools to install | We link to the [install page](https://calyxos.org/install/) |
| [/e/OS Installer](https://gitlab.e.foundation/Uzuul/eos-installer) (browser) | GPL-3.0 | Finds the phone, leads through unlocking, flashing and locking | We read the same downloads, with our own steps and no locking |
| [Easy Installer](https://gitlab.e.foundation/e/devices/easy-installer) of /e/OS (desktop) | GPL-3.0 | An older attempt at the same | Not used; whether it is still kept up was not checked |

### The config format of UBports

`v2/devices/<codename>.yml` in [installer-configs](https://github.com/ubports/installer-configs)
(GPL-3.0). The parts worth knowing:

- `aliases` are other names of the same phone, `doppelgangers` phones that look like it. An alias can also
  be a second model: `enchilada` covers `fajita`. Our tables keep these apart.
- `operating_systems[].steps[]` hold `actions` such as `fastboot:flash`, `fastboot:erase` or
  `fastboot:set_active`, a `condition` on an option the person chose, and a `fallback` for when the action
  fails, mostly a `core:user_action` in words.
- `unlock` lists what to confirm before anything else: the model, the Android version, the bootloader.

The bench has no `set_active`: such a recipe runs only when the phone is on that slot already.

## Low-level tools

| Tool | Licence | What it does | For the bench |
|---|---|---|---|
| [samloader-rs](https://github.com/topjohnwu/samloader-rs) | Apache-2.0 | Downloads Samsung firmware and flashes it in download mode; LineageOS's wiki uses it | Samsung phones stay guided. A first candidate to add, but it can also write the partition table |
| [Heimdall](https://github.com/Benjamin-Dobell/Heimdall) | MIT | Flashes Samsung phones in download mode; last change 2024-08. A [fork](https://git.sr.ht/~grimler/Heimdall) exists; its licence was not checked | Not used |
| [edl](https://github.com/bkerler/edl) | GPL-3.0 | Talks to Qualcomm's emergency mode with a signed loader for the chip | Not used: it reaches every partition, so nothing stops a mistake |

## What we took over

- A person confirms what no command can read, such as the firmware version, before the first write.
- The project's own install page decides. A phone whose page and table disagree is guided.
- Releases come from the published index with a checksum, never from a link in a guide.
