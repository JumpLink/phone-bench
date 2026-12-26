# Android and Linux on one phone

No install of the bench sets this up yet. For a phone that has both systems there are the
[shared folders](systems.md#folders-two-systems-share) and the
[update of the second Android](systems.md#an-update-of-the-second-android). The question: can the bench put an Android and a Linux such as Atoll on the same
phone?

**Yes, on phones with two slots and mainline Linux. The OnePlus 6 and 6T are the ones to start with.** A phone with one
slot, like the Mi 10T Pro, can do it too, but needs more: see "Phones with one slot".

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
`userdata`. Two ways to choose what starts:

1. **The computer chooses.** `boot` belongs to one system, the bench starts the other with `fastboot boot`. Nothing more
   is written, but it needs the cable each time.
2. **A menu in `boot`** that starts either system. An Android update brings its own `boot` and would replace the menu,
   so the bench has to put it back.

[xiaomi-lmi-linux-port](https://github.com/electropica/xiaomi-lmi-linux-port) went both steps on a Poco F2 Pro, which has
the same chip as the Mi 10T Pro: LineageOS and Mobian, first chosen by the computer, then by a menu. That is what its
records say; we have not tried it. No Linux in our list supports the Mi 10T Pro yet, so that comes first.

## What makes it hard

1. **The partition table.** The bench never writes it today, and a mistake there can cost the phone. It would be the
   one exception, with a copy of the table on the computer first, and only for models where a person has tried it.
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

1. Atoll publishes an image for the 6T that the bench can install alone.
2. By hand on one 6T: both systems, ten changes in each direction, one Android update.
3. The recipe in the bench, marked "not tested yet" like the others, with the question that names the risk.
4. A button "Start the other system".
