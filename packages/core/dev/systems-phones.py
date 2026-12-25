#!/usr/bin/env python3
"""Writes the phone tables in src/systems/providers/data/ from the data of the projects.

    python3 -I packages/core/dev/systems-phones.py SOURCES
    npx oxfmt packages/core/src/systems/providers/data

SOURCES is a folder with these parts; the script itself fetches nothing:

    lineage_wiki/       a clone of github.com/LineageOS/lineage_wiki
    installer-configs/  a clone of github.com/ubports/installer-configs
    e-devices.json      {codename: ...} of images.ecloud.global/api/v2/devices, all pages
    e-docs/CODENAME     https://doc.e.foundation/devices/CODENAME/install

The tables hold facts only (names, partitions, versions), no text of the sources. A phone gets a
recipe when every field of the source is one this script knows. Everything else is guided.
"""

import glob
import html
import json
import os
import re
import sys
from collections import defaultdict

import yaml

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "../src/systems/providers/data")

# The templates that end in `recovery_install_fastboot_generic.md` and add nothing but the unlocking,
# which is not ours. Left out on purpose: `custom` (an outside guide unlocks the phone), `lg`, `huawei`,
# `htc`, `sony` and `lenovo` (special cases), `nubia` (unlocks again for each session).
PLAIN_METHODS = {
    f"fastboot_{name}"
    for name in (
        "fairphone generic nexus motorola nokia oneplus_tmo oplus oppo_china realme realme_china "
        "unlocked xiaomi xiaomi_hyperos zenfone zte"
    ).split()
}
WRITABLE = {"boot", "init_boot", "vendor_boot", "vendor_kernel_boot", "dtbo", "vbmeta", "recovery"}
TYPES = {"phone", "phone (slider)", "tablet", "foldable"}
SPECIAL = (
    "uses_twrp",
    "custom_recovery_link",
    "custom_recovery_codename",
    "is_ab_rdap",
    "requires_fastbootd",
    "needs_fastboot_boot",
    "has_no_usb",
    "required_bootloader",
    "install_variant",
)
# Every other field of the wiki the script has looked at. A phone with a field that is in none of these
# lists is guided: the field may stand for a step.
HARMLESS = set(
    "architecture battery bluetooth cameras carrier codename cpu cpu_cores cpu_freq current_branch "
    "custom_unlock_cmd dimensions download_boot firmware_update format_on_upgrade gpu image is_ab_device "
    "is_unlockable kernel maintainers models name network peripherals quirks ram release screen sdcard soc "
    "storage tree type variant vendor vendor_short versions wifi".split()
)
USED = set(
    "before_install before_install_device_variants before_lineage_install before_recovery_install "
    "install_method recovery_boot recovery_partition_name recovery_reboot".split()
)

# Phones of /e/OS the LineageOS wiki does not have; names from doc.e.foundation.
E_NAMES = {
    "dream2lte": ("Samsung", "Galaxy S8+"),
    "dreamlte": ("Samsung", "Galaxy S8"),
    "emerald": ("Teracube", "2e (2021)"),
    "GS290": ("Gigaset", "GS290"),
    "GS6_Venus": ("Gigaset", "GS6 / GS6 PRO"),
    "mimir": ("Volla", "Tablet"),
    "one": ("Murena", "One"),
    "sapphire": ("Teracube", "2s (2025)"),
    "tetris": ("Nothing", "CMF Phone 1"),
    "two": ("Murena", "Two"),
    "zirconia": ("Teracube", "2e (2020)"),
}
# What a bootloader answers besides the codename. `apollo` is a Sony codename too: the maker decides then.
# Sources: openandroidinstaller, assets/configs/apollo.yaml; packages/host/src/xiaomi/fastboot.ts.
ALIASES = {"apollon": ["apollo"]}
# Vendors as the UBports names spell them.
VENDORS = {"Oneplus": "OnePlus", "Asus": "ASUS", "Nexus": "Google"}
# Chips, true for many phones.
CHIPS = re.compile(r"^(msm|sdm|sm)\d+$")


def load(pattern):
    for path in sorted(glob.glob(pattern)):
        with open(path, encoding="utf-8") as file:
            yield yaml.safe_load(file)


def entry(device):
    """How a person gets from the bootloader into the recovery, or None when the words are new."""
    reboot = device.get("recovery_reboot")
    if reboot == "fastboot_reboot":
        return "command"
    if reboot == "fastboot_menu":
        return "menu"
    if reboot is not None:
        return None
    text = re.sub(r"</?kbd>", "", device.get("recovery_boot") or "")
    match = re.fullmatch(r"With the device powered off, hold Volume (Up|Down) \+ Power(.*)", text, re.S)
    if not match:
        return None
    key, rest = match.group(1).lower(), match.group(2).strip()
    if rest == "." or re.fullmatch(r'\. Keep holding both buttons until the "\w+" logo .* then release\.', rest):
        return f"hold-{key}"
    if re.fullmatch(r"until the \w+ logo appears, then release Power for a second and hold it again .*", rest):
        return f"again-{key}"
    return None


def firmware(device):
    """(reason, android): why the firmware rules an install out, or which Android has to be there."""
    before = device.get("before_install")
    if before is None:
        return None, None
    if before["instructions"] != "needs_specific_android_fw":
        return "special", None
    version = str(before.get("version", ""))
    # Without one plain version there is a choice, or the requirement differs by model number.
    if device.get("before_install_device_variants"):
        return "special", None
    return (None, version) if re.fullmatch(r"\d+(\.\d+)*", version) else ("special", None)


def recipe(device):
    """(reason, recipe) of one LineageOS device file."""
    if device["install_method"] not in PLAIN_METHODS:
        return ("special" if device["install_method"].startswith("fastboot") else "tool"), None
    if any(device.get(key) for key in SPECIAL):
        return "special", None
    unknown = {key for key, value in device.items() if value} - HARMLESS - USED - set(SPECIAL)
    if unknown:
        print(f"{device['codename']}: new fields {sorted(unknown)}, left to the guide", file=sys.stderr)
        return "special", None
    if device.get("before_lineage_install"):
        slots = device["before_lineage_install"] == "ab_copy_partitions"
        return ("slots" if slots else "special"), None
    reason, android = firmware(device)
    if reason:
        return reason, None
    first = device.get("before_recovery_install") or {"instructions": "boot_stack", "partitions": []}
    if (
        not isinstance(first, dict)
        or first["instructions"] != "boot_stack"
        or first.get("reboot_fastbootd")
        or not set(first["partitions"]) <= WRITABLE
    ):
        return "special", None
    enter = entry(device)
    recovery = device["recovery_partition_name"]
    if enter is None or recovery not in WRITABLE:
        return "special", None
    # An image that is flashed as the recovery anyway must not be written twice.
    before = [part for part in first["partitions"] if part != recovery]
    result = {"recovery": recovery, "enter": enter}
    if before:
        result["before"] = before
    if android:
        result["android"] = android
    # The package writes firmware by itself: a warning, see rule 3 of docs/systems.md.
    if (device.get("before_install") or {}).get("ships_fw"):
        result["shipsFirmware"] = True
    return None, result


def lineage(sources):
    """All wiki devices by codename, and the rows of those with builds."""
    devices = defaultdict(list)
    for device in load(f"{sources}/lineage_wiki/_data/devices/*.yml"):
        devices[device["codename"]].append(device)
    names, rows = {}, {}
    for codename, variants in devices.items():
        label = " / ".join(dict.fromkeys(str(device["name"]) for device in variants))
        names[codename] = (variants[0]["vendor"], label)
        # A device without maintainers has no builds.
        if not all(device["maintainers"] for device in variants) or variants[0]["type"] not in TYPES:
            continue
        results = [recipe(device) for device in variants]
        reasons = [reason for reason, _ in results if reason]
        row = row_of(codename, names[codename])
        if reasons:
            row["manual"] = reasons[0]
        elif any(found != results[0][1] for _, found in results):
            row["manual"] = "special"
        else:
            row["recipe"] = results[0][1]
            models = [str(number) for device in variants for number in device.get("models") or []]
            # A list that leaves out a variant would call a right phone wrong.
            if models and all(device.get("models") for device in variants):
                row["models"] = sorted(set(models))
        rows[codename] = row
    return names, rows


def row_of(codename, name, aliases=()):
    aliases = [*ALIASES.get(codename, []), *aliases]
    return {"codename": codename, "vendor": name[0], "name": name[1], "aliases": list(aliases)}


def e_steps(path):
    """(partitions in flash order, android) of an install page of /e/OS."""
    with open(path, encoding="utf-8") as file:
        text = re.sub(r"<(script|style).*?</\1>", "", file.read(), flags=re.S)
    text = html.unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", text)))
    flashed = re.findall(r"fastboot flash ([a-z_]+) (?:<|recoveryfile)", text)
    versions = set(re.findall(r"required version is\s+Android ([0-9.]+[0-9]|[0-9])", text))
    return flashed, versions


def e_os(sources, names, lineage_rows):
    with open(f"{sources}/e-devices.json", encoding="utf-8") as file:
        codenames = json.load(file)
    rows = {}
    for codename in codenames:
        name = names.get(codename) or E_NAMES.get(codename)
        if name is None:
            print(f"/e/OS: no name for {codename}, left out", file=sys.stderr)
            continue
        row = row_of(codename, name)
        base = lineage_rows.get(codename, {})
        found = dict(base.get("recipe") or {})
        page = f"{sources}/e-docs/{codename}"
        if found and os.path.exists(page):
            flashed, versions = e_steps(page)
            # Only where the page of /e/OS itself names the same partitions in the same order.
            if flashed != [*found.get("before", []), found["recovery"]] or len(versions) > 1:
                found = {}
            elif versions:
                found["android"] = versions.pop()
        else:
            found = {}
        if found:
            row["recipe"] = found
            if "models" in base:
                row["models"] = base["models"]
        else:
            row["manual"] = base.get("manual", "special")
        rows[codename] = row
    return rows


def ubuntu_touch(sources, names):
    rows = {}
    configs = [
        config
        for config in load(f"{sources}/installer-configs/v2/devices/*.yml")
        if any(system["name"] == "Ubuntu Touch" for system in config["operating_systems"])
    ]
    known = set(names) | {config["codename"] for config in configs}
    for config in configs:
        codename = config["codename"]
        vendor, _, rest = config["name"].partition(" ")
        own = (VENDORS.get(vendor, vendor), rest)
        name = names.get(codename, own)
        # `merlin` is a Motorola in the wiki and a Xiaomi here: one codename, two phones.
        if name[0] != own[0] and vendor != "Nexus":
            name = own
        aliases = [alias for alias in config.get("aliases") or [] if alias != codename and not CHIPS.match(alias)]
        rows[codename] = row_of(codename, name, [alias for alias in aliases if alias not in known])
        # A second phone the same config covers, such as fajita beside enchilada.
        for alias in aliases:
            if alias in known and names.get(alias, name)[0] == name[0]:
                rows.setdefault(alias, row_of(alias, names.get(alias, name)))
    # `OnePlus6T` belongs to the 6T, whatever file it stands in.
    if "OnePlus6T" in rows["enchilada"]["aliases"]:
        rows["enchilada"]["aliases"].remove("OnePlus6T")
        rows["fajita"]["aliases"].append("OnePlus6T")
    return rows


def write(name, constant, kind, head, rows):
    lines = [f"// {line}".rstrip() for line in head]
    lines += [
        "//",
        "// Generated by packages/core/dev/systems-phones.py: do not edit.",
        "",
        f"import type {{ {kind} }} from '{'../recovery.js' if kind == 'RecoveryPhone' else '../../types.js'}';",
        "",
        f"export const {constant}: readonly {kind}[] = [",
        *(f"    {json.dumps(rows[key], ensure_ascii=False)}," for key in sorted(rows, key=str.lower)),
        "];",
    ]
    with open(os.path.join(OUT, name), "w", encoding="utf-8") as file:
        file.write("\n".join(lines) + "\n")
    automatic = sum("recipe" in row for row in rows.values())
    print(f"{name}: {len(rows)} phones, {automatic} with a recipe")


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    sources = sys.argv[1]
    os.makedirs(OUT, exist_ok=True)
    names, rows = lineage(sources)
    write(
        "lineageos.ts",
        "LINEAGEOS_PHONES",
        "RecoveryPhone",
        [
            "The phones with LineageOS builds and how their recovery gets onto them.",
            "",
            "Source: github.com/LineageOS/lineage_wiki, _data/devices. Facts only, no text of the wiki.",
        ],
        rows,
    )
    write(
        "e-os.ts",
        "E_OS_PHONES",
        "RecoveryPhone",
        [
            "The phones with /e/OS builds and how their recovery gets onto them.",
            "",
            "Sources: images.ecloud.global/api/v2/devices, the install pages of doc.e.foundation (CC BY-SA) and",
            "github.com/LineageOS/lineage_wiki. Facts only, no text of the pages.",
        ],
        e_os(sources, names, rows),
    )
    write(
        "ubuntu-touch.ts",
        "UBUNTU_TOUCH_PHONES",
        "PhoneModel",
        [
            "The phones the UBports installer offers Ubuntu Touch for.",
            "",
            "Source: github.com/ubports/installer-configs, v2/devices (GPL-3.0). Names only.",
        ],
        ubuntu_touch(sources, names),
    )


main()
