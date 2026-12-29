# Android and Linux on one phone

No install of the bench sets this up yet. For a phone that has both systems there are the
[shared folders](systems.md#folders-two-systems-share) and the
[update of the second Android](systems.md#an-update-of-the-second-android). The question: can the bench put an Android and a Linux such as Atoll on the same
phone?

**Yes. On a Xiaomi Mi 10T Pro it runs: LineageOS 24 and [Atoll](https://github.com/atoll-os/atoll), each with its own data,
set up by hand in December 2026.** The bench cannot offer it as a choice yet, because Atoll publishes no image for a phone
so far. Phones with two slots, such as the OnePlus 6 and 6T, have an easier way, which nobody has tried.

## Which Linux can sit beside Android

It must run from a partition of its own, start from a boot image and leave the rest of the phone alone.

| Linux | Beside Android | What is missing |
| --- | --- | --- |
| Atoll on the Mi 10T Pro | works, set up by hand | a published image, then the recipe |
| Atoll on the OnePlus 6 and 6T | should work, with the two slots | a published image, and one try |
| Mobian on phones with a Snapdragon | should work: a boot image and a root image | an index of its images that names versions and checksums |
| Omamobile on the Mi 10T Pro | not as it is: its install replaces Android | an install into a partition of its own |
| Ubuntu Touch, Droidian, Sailfish OS | no: they start on the vendor part of one certain Android and use its data partition | |

## How it would work on the 6T

| Part | Android | Linux |
| --- | --- | --- |
| Kernel | `boot_a` | `boot_b` |
| System | `system_a`, `vendor_a` | in its own partition |
| Data | `userdata`, made smaller | the same partition, called `linux` |

The slot decides what starts. `fastboot set_active` changes it, and so can both systems from the inside
(`bootctl` in Android, `qbootctl` in Linux), so later one tap can be enough to change over.

VibeOS, the base of Atoll, has an installer that carves a `linux` partition out of `userdata` and keeps the old
partition table for the way back. It does so on other phones; for the 6T this has to be checked.

## Phones with one slot

There is one `boot` for both systems. Android keeps `super`, `dtbo` and `recovery`, and Linux gets a partition cut from
`userdata`. Three ways to choose what starts:

1. **The computer chooses.** `boot` belongs to one system, the bench starts the other with `fastboot boot`. Nothing more
   is written, but it needs the cable each time.
2. **A menu in `boot`** that starts either system. An Android update brings its own `boot` and would replace the menu,
   so the bench has to put it back.

3. **`recovery` is the second `boot`.** This is how the Mi 10T Pro does it: Atoll starts from `boot`, Android from
   `recovery`. Atoll's power menu has "Restart to Android…", and a plain restart leads back to Atoll. The price: there is no
   recovery left on the phone, so an Android update goes through the computer.
   [The bench does that](systems.md#an-update-of-the-second-android).

[xiaomi-lmi-linux-port](https://github.com/electropica/xiaomi-lmi-linux-port) went the first two ways on a Poco F2 Pro, which
has the same chip as the Mi 10T Pro: LineageOS and Mobian, first chosen by the computer, then by a menu. That is what its
records say; we have not tried it.

## What makes it hard

1. **The partition table.** A mistake there can cost the phone. The bench writes it in one case today, for the
   [shared partition](shared-partition.md), with a copy of the table on the computer first, and only on models where a
   person has tried it. An install beside Android needs the same care.
2. **Updates of Android** write into the other slot, so they would overwrite the kernel of Linux. They have to
   be off, or the bench installs them and puts Linux back.
3. **The slot is more than a flag.** On another phone (Xiaomi Pad 5) changing it from a recovery left the phone in
   fastboot, because the storage's boot unit has to change too. Only `set_active` of the bootloader did both.
4. **Both share** the modem's and the sensors' data (`persist`, `modemst`). Neither system may format them.
5. **Android encrypts its data**, so Linux cannot read the photos there. A shared folder needs a partition of its own.

## The folders at the install of a second system

The choice of the shared folders belongs on the page of the plan, before the one question, because the sizes and the
folders are decided in the same moment:

1. **How much room** Linux and the shared folders get. The rest stays with Android.
2. **The folders**, with the switches of the page "Shared folders" and its two notes.
3. **One question** that names all of it: Android loses its data, because its encrypted partition is made anew and
   smaller.

`linux` and `shared` are then cut in one change of the partition table, so nothing has to be shrunk later. Without a
folder there is no partition `shared`.

## Steps

1. Atoll publishes an image for a phone that the bench can install alone.
2. The recipe for the Mi 10T Pro: LineageOS first, then the partitions `linux` and `shared` in one change of the table, Atoll
   into `boot`, Android's boot image into `recovery`. One question names what is lost. Marked "not tested yet" until
   somebody reports it.
3. A button "Start the other system".
4. By hand on one OnePlus 6T with the two slots: ten changes in each direction, one Android update. Then its recipe.
