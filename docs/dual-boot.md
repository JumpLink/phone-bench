# Android and Linux on one phone

An idea, nothing of it is built. The question: can the bench put an Android and a Linux such as Atoll on the same
phone?

**Yes, on phones with two slots and mainline Linux. The OnePlus 6 and 6T are the ones to start with.** On a phone
like the Mi 10T Pro it is not worth it: it has one slot, and no Linux in our list supports it.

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

## What makes it hard

1. **The partition table.** The bench never writes it today, and a mistake there can cost the phone. It would be the
   one exception, with a copy of the table on the computer first, and only for models where a person has tried it.
2. **Updates of Android** write into the other slot, so they would overwrite the kernel of Linux. They have to
   be off, or the bench installs them and puts Linux back.
3. **The slot is more than a flag.** On another phone (Xiaomi Pad 5) changing it from a recovery left the phone in
   fastboot, because the storage's boot unit has to change too. Only `set_active` of the bootloader did both.
4. **Both share** the modem's and the sensors' data (`persist`, `modemst`). Neither system may format them.
5. **Android encrypts its data**, so Linux cannot read the photos there. A shared folder needs a partition of its own.

## Steps

1. Atoll publishes an image for the 6T that the bench can install alone.
2. By hand on one 6T: both systems, ten changes in each direction, one Android update.
3. The recipe in the bench, marked "not tested yet" like the others, with the question that names the risk.
4. A button "Start the other system".
