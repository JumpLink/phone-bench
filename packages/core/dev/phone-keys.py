#!/usr/bin/env python3
"""Writes src/guide/data/phone-keys.ts: how large the phones are and which keys start them where.

    python3 -I packages/core/dev/phone-keys.py LINEAGE_WIKI
    npx oxfmt packages/core/src/guide/data

LINEAGE_WIKI is a clone of github.com/LineageOS/lineage_wiki; the script itself fetches nothing.
The table holds facts only (sizes, keys), no text of the wiki. A sentence this script does not know
gives no keys: a wrong combination is worse than none. It lists those on stderr.

A combination is a short word, read by src/guide/phones.ts:

    keys    U D volume up and down, P power, H home, B Bixby; all of them are down together
    c       after the keys: connect the USB cable while they are down
    + -     before the keys: the USB cable is connected, or it is not
    >m      then choose the entry in a menu
    >a      let go of Power at the logo and press it again
    >r      let go of Power and keep the others
"""

import glob
import json
import os
import re
import sys
from collections import Counter, defaultdict

import yaml

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "../src/guide/data/phone-keys.ts")
TYPES = {"phone", "phone (slider)", "tablet", "foldable"}
LETTER = {"volume up": "U", "volume down": "D", "power": "P", "home": "H", "bixby": "B"}
KEY = r"(?:Volume Up|Volume Down|Power|Home|Bixby)"
KEYS = rf"(?P<keys>{KEY}(?: (?:\+|and) {KEY})*)"
OFF = r"With the device powered (?:off|down)"

# What may stand before the keys. `Reboot and hold` is the same as from off, with the cable in.
START = [
    (rf"{OFF}, (?:hold|press) ", ""),
    (rf"{OFF} and (?:the USB cable|usb) unplugged, hold ", "-"),
    (rf"{OFF} and plugged into USB port, hold ", "+"),
    (r"With USB plugged in, hold ", "+"),
]
WORD = r'"[^"]+"'
# What may stand after them.
END = [
    (r"\.?", ""),
    (rf"\. Keep holding (?:both |all )?buttons until the (?:words?|text|{WORD}) .*release(?: all buttons)?\.", ""),
    (r"\. Keep holding both buttons until the device vibrates, then release\.", ""),
    (r"\. When the (?:screen lights up|blue text appears), release the buttons\.", ""),
    (r"\. Release when boot logo appears\.", ""),
    (r" until the screen flashes twice, then release both\.", ""),
    (r" until the bootloader appears, then release the buttons\.", ""),
    (r"\. In order to exit download mode .*", ""),
    (r",? (?:and|then) (?:connect|insert) (?:it to the computer|(?:the |a )?USB cable(?: to PC)?)(?:\..*)?", "c"),
    (r" while plugging it into a PC\.?", "c"),
    (r" while the device is connected to a PC via USB cable\.", "+"),
    (r", then select \"Recovery mode\" using Volume keys\.", ">m"),
    (r"\. Then use the menu to select \*?Recovery Mode\*?\.", ">m"),
    (r"\. Then select recovery from bootloader using the hardware keys\.", ">m"),
    (r"\. On the next screen (?:\(fastboot mode\) )?use .* to scroll .* to select\.", ">m"),
    (r" until the bootloader appears, then release the buttons\. Use the volume buttons to scroll .*", ">m"),
    (r"\. When the boot menu text appears, release the buttons and choose (?:recovery|fastboot)\.", ">m"),
    (rf"\. Keep holding both buttons until the word {WORD} appears on the screen, then select recovery .*", ">m"),
    (r" until the \w+ logo appears, then release Power for a second and hold it again .*", ">a"),
    (r"\. Let go of Power immediately when the phone vibrates, but keep holding the two other keys\.", ">r"),
    (r"\. When \S+ splash appears, release Power and keep pressed Volume Up until recovery appears\.", ">r"),
    (r"\. When the device vibrates, release Power, wait a second, then release Volume (?:Up|Down)\.", ">r"),
    (rf"\. Keep holding both buttons until the {WORD} logo .* release Power but keep holding Volume Up\.", ">r"),
]


def combination(text):
    """The short word for a sentence of the wiki, "" when it is new."""
    text = re.sub(r"\s+", " ", re.sub(r"</?kbd>", "", text or "")).strip()
    text = re.sub(r"Volume up", "Volume Up", text)
    text = re.sub(r"^Reboot and immediately hold ", "With USB plugged in, hold ", text)
    for start, cable in START:
        for end, then in END:
            match = re.fullmatch(start + KEYS + end, text)
            if not match:
                continue
            keys = {LETTER[key.lower()] for key in re.split(r" (?:\+|and) ", match["keys"])}
            word = "".join(letter for letter in "UDHBP" if letter in keys)
            if then == "+":
                return f"+{word}"
            return f"{cable}{word}{then}"
    return ""


def size(device):
    """Width and height in portrait, as `74.8x157.5`; a foldable counts as it is when closed."""
    found = device.get("dimensions")
    if isinstance(found, list):
        found = next(iter(found[0].values()))
    if not isinstance(found, dict):
        return ""
    sides = sorted((float(found["width"]), float(found["height"])))
    return "x".join(f"{side:g}" for side in sides)


def mode(device):
    method = str(device.get("install_method"))
    if device["vendor"] == "Samsung":
        return "download"
    return "fastboot" if method.startswith("fastboot") or device["vendor"] in ("Google", "Sony") else "other"


def most_common(words):
    found = Counter(word for word in words if word).most_common(1)
    return found[0][0] if found else ""


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    variants = defaultdict(set)
    vendors = defaultdict(list)
    known = total = 0
    for path in sorted(glob.glob(f"{sys.argv[1]}/_data/devices/*.yml")):
        with open(path, encoding="utf-8") as file:
            device = yaml.safe_load(file)
        if device["type"] not in TYPES:
            continue
        words = []
        for field in ("download_boot", "recovery_boot"):
            text = device.get(field)
            text = "" if text == "None" else text
            words.append(combination(text))
            total += bool(text)
            known += bool(words[-1])
            if text and not words[-1]:
                print(f"{device['codename']} {field}: {' '.join(text.split())}", file=sys.stderr)
        row = (size(device), mode(device), *words)
        variants[device["codename"].lower()].add(row)
        vendors[device["vendor"]].append(row)
    # One codename with two answers says nothing for sure.
    rows = {
        codename: [column.pop() if len(column) == 1 else "" for column in map(set, zip(*found))]
        for codename, found in variants.items()
    }
    usual = {
        vendor: ["", most_common(row[1] for row in found), *(most_common(row[at] for row in found) for at in (2, 3))]
        for vendor, found in vendors.items()
        if len(found) >= 5
    }
    lines = [
        "// How large the phones are and which keys start them into their bootloader and recovery.",
        "//",
        "// Source: github.com/LineageOS/lineage_wiki, _data/devices. Facts only, no text of the wiki.",
        "//",
        "// Generated by packages/core/dev/phone-keys.py, which explains the words: do not edit.",
        "",
        "/** The size in millimetres, what the first keys lead to, those keys, and the keys for the recovery. */",
        "export type KeyRow = readonly [size: string, mode: string, bootloader: string, recovery: string];",
        "",
        "export const PHONE_KEYS: Readonly<Record<string, KeyRow>> = {",
        *(f"    {json.dumps(key)}: {json.dumps(rows[key])}," for key in sorted(rows)),
        "};",
        "",
        "/** What most phones of a maker use. */",
        "export const USUAL_KEYS: Readonly<Record<string, KeyRow>> = {",
        *(f"    {json.dumps(key)}: {json.dumps(usual[key])}," for key in sorted(usual)),
        "};",
    ]
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", encoding="utf-8") as file:
        file.write("\n".join(lines) + "\n")
    print(f"{len(rows)} phones, {known} of {total} sentences understood")


main()
