# HTC One M7 (m7ul)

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
