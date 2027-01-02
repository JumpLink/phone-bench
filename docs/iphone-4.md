# iPhone 4: from DFU mode to Linux

The bench talks to an iPhone in DFU mode, to its bootrom exploits and to the openiBoot console it ends up in, all
over the WebUSB API. The scope is the Apple A4 (chip `CPID:8930`): the SHAtter exploit, the loadibec boot chain that
carries it into openiBoot, and the openiBoot console (OiBC), which leads to a Linux kernel.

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

## The boot stages

`apple-boot --stage <stage>` runs the chain up to a stage (`auto` runs the
whole chain into openiBoot):

| stage | what it does |
|---|---|
| `ibss_dfu` | Apple's own iBSS DFU image |
| `ibss` | Apple's iBSS DFU image and syringe's patched iBSS in one pwned session, then the iBoot command `go` |
| `payload` | the openiBoot image, then `go jump 0x41000000` |

The chain starts from pwned DFU (or iBSS in recovery mode for the later
stages). `apple-pwn` is what gets a plain SecureROM device there.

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

## What is written, and where

`apple-pwn` is the only command that runs code on the phone, through the
bootrom exploit; it writes SecureROM RAM only. The refusal of a wrong chip
or an already-pwned device happens before the first byte goes out. Every
other write goes to the library or to the phone's RAM over the console.

The device has to be in **plain SecureROM DFU mode** for the exploit
(`05ac:1227`). The chain ends in the openiBoot console (`0525:1280`), and
that is where `apple-oib` runs.
