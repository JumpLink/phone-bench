# Phone Bench

**Plug in a phone, see which systems it can run, and install one.** Android without Google or a real Linux: Phone Bench
recognises the phone on the cable, lists what fits, downloads and checks the files and does the steps. Where a hand is
needed, it shows which keys to press.

![The app: phones on the cable on the left, the systems for one of them on the right](docs/images/systems.png)

The app is made for the desktop, the tablet and the phone, so that a phone with Linux can one day set up another one by
cable. There is also a command line, and a server that lets an AI agent work at the bench.

| Choose a system | Read what happens | Press the right keys |
| --- | --- | --- |
| ![The systems for a phone, each with its test result](docs/images/phone-systems.png) | ![The plan of an install, with what will be erased](docs/images/phone-install.png) | ![A drawing of the phone with the keys for fastboot marked](docs/images/phone-keys.png) |

The pictures show the demo of the app; its phones and test results are made up.

> [!WARNING]
> **This is an early project.** An install erases the phone, and a failed one can leave it without a system. So far one
> install is confirmed on a real phone: LineageOS 24 on the Xiaomi Mi 10T Pro. Everything else is written from the
> guides of the projects and says **Not tested yet**. [Tell us how yours went.](https://github.com/JumpLink/phone-bench/issues/new?template=install-report.yml)

## What it does

- **Finds the phone** by itself and says what stands in the way, such as a locked bootloader.
- **Installs a system** after one question that names what will be lost. Every file is checked first. The bench
  itself never writes the bootloader, the modem or the partition table; the package of some systems brings firmware for
  exactly that phone.
- **Shows the keys** for fastboot, recovery and other modes on a drawing of the phone.
- **Saves what exists only once**: the IMEI data and the calibration of the sensors.
- **Unlocks the Xiaomi Mi 10T Pro** with your own Xiaomi account. For other phones it shows the way of the maker.
- **Writes the report** of an install. You read it and send it yourself; nothing is sent on its own.

## The systems

The bench knows about 450 phones and tablets. On about 150 of them it can install a system by itself; for the rest it
leads to the installer or the guide of the project.

| | Phone Bench installs it, depending on the phone | Phone Bench leads to the project |
| --- | --- | --- |
| **Android** | LineageOS, /e/OS, MIUI as the way back | GrapheneOS, CalyxOS, iodéOS |
| **Linux** | Nura, Denial Mobile | Ubuntu Touch, Mobian, Droidian, Sailfish OS, VibeOS, Cheip OS, Omamobile |

[How it decides, and how to add a system](docs/systems.md)

## Try it

You need Linux with GJS, GTK 4 and libadwaita, Node.js with npm for the build, and `adb` and `fastboot`.

```
git clone https://github.com/JumpLink/phone-bench
cd phone-bench
npm install
npm run build
PHONE_BENCH_DEMO=1 packages/app/bin/phone-bench-app   # a look around, without a phone
packages/app/bin/phone-bench-app                      # with the phones on your cable
```

The same on the command line:

```
packages/cli/bin/phone-bench system-phones                  # what is on the cable
packages/cli/bin/phone-bench system-offers fajita           # what a OnePlus 6T can get
packages/cli/bin/phone-bench system-install nura --dry-run  # the steps for the phone on the cable, nothing is written
```

[All commands for phones and systems](docs/commands.md). `phone-bench --help` lists the others too.

## Bring a system to a new phone

The bench is also a tool for people who port Android or Linux:

- `system-capture` saves the drivers, the firmware and the hardware facts of a phone, from Android, from a download of
  the maker or over SSH from a running Linux.
- `system-hardware` lists its chips and says which of them the mainline kernel knows.
- `system-port-state` says how far a port is: which chips have a driver, which wait, which firmware is missing.
- `system-boot-check` and `system-try` check a boot image you built and start it once from memory. The bench writes
  nothing to the phone for that. When a Qualcomm bootloader kept a log of its starts,
  `system-try` also says why it refused the image.
- `system-boot-for-recovery` makes an image for the recovery partition out of a boot image, so that a phone holds two
  systems.
- `system-shared-folders` shows or changes the folders that Linux and Android on one phone share: pictures, videos,
  music, downloads, documents. [How it works](docs/systems.md#folders-two-systems-share).
- `system-shared-partition` shows whether such a phone has room for the partition these folders need, makes it, and takes it
  away again. [How it works](docs/shared-partition.md).
- `system-update-android` updates the Android of a phone that has a Linux in `boot` and Android in `recovery`, which cannot
  do it itself. [How it works](docs/systems.md#an-update-of-the-second-android).
- `system-zip` installs a zip for the recovery with nobody at the phone. Tried on one phone model so far, the Mi 10T Pro;
  [how it works](docs/systems.md#a-zip-with-nobody-at-the-phone).

[More about the captures](docs/systems.md#the-capture-for-a-port)

## For AI agents

`phone-bench mcp` serves the bench over the Model Context Protocol. It changes no device; `--allow-write` adds the
tools that do. An install still needs its own confirmation.

```json
{"mcpServers": {"phone-bench": {"command": "/path/to/phone-bench/packages/cli/bin/phone-bench", "args": ["mcp"]}}}
```

## Other devices on the bench

| Device | What for |
| --- | --- |
| [iPhone 4](docs/iphone-4.md) | from DFU mode through openiBoot to Linux |
| [HTC One M7](docs/htc-one-m7.md) | work on mainline Linux: console, restart, crash logs |
| [Phones with Debian-based Linux](docs/linux-phones.md) | backup and restore over SSH |
| Nintendo Switch | recovery mode, memory card, Linux; also [in the browser](packages/web/README.md) |

## Working on it

| Package | Holds |
| --- | --- |
| `packages/core` | the protocols and rules as pure TypeScript, tested without a device |
| `packages/host` | what touches the computer: USB, files, programs, network |
| `packages/cli` | the command line and the MCP server |
| `packages/app` | the app, with GTK 4 and libadwaita |
| `packages/web` | a page that talks to a Switch over WebUSB |

Everything runs on GJS through [gjsify](https://github.com/gjsify/gjsify). `npm run check`, `npm run lint` and `npm test`
check a change; no test needs a device. The rules are in [AGENTS.md](AGENTS.md).

More to read: [the design of the app](docs/app-design.md), [Android and Linux on one phone](docs/dual-boot.md),
[installers of other projects](docs/reference-projects.md).

## Licence

AGPL-3.0-or-later. See [LICENSE](LICENSE).
