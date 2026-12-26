# The app: phone, tablet, desktop

The rules are in [AGENTS.md](../AGENTS.md#the-app). This is what is there and what is still to do.

| Width | Layout |
| --- | --- |
| up to 640sp | one page at a time, back by button or swipe |
| above | the list of phones beside the page |

## Templates

What a page looks like is in a Blueprint file beside its class (`pages/offer-page.blp`), and the class fills in the
data. `npm run types -w @phone-bench/app` writes the `.d.blp.ts` files with the ids; `check` fails on a stale one.

- **In code:** rows and toggles that come from data, the view of Priel (optional, so no template can name it) and
  the drawing of a phone.
- **No template on a base class.** GJS would hand it to every subclass, and GTK refuses it there. `BenchPage`
  has none, so each page's template holds the whole frame.
- **States of a page** are children of one `Gtk.Stack`, so nothing is built twice.

## The key guide

Every phone in the list has a drawing with its keys, in the size of the phone (`profileFor` in
`core/src/guide/phones.ts`). The keys to hold are coloured, have an arrow and a name.

- **Which keys:** `guide/data/phone-keys.ts`, generated from the LineageOS wiki by `core/dev/phone-keys.py`.
  A phone that is not in there gets the usual keys of its maker, and the guide says that nobody has confirmed
  them. A phone without Android gets a drawing and no combination.
- **Where they sit:** no project publishes that. `guide/layouts.ts` has what is usual for the maker, and the
  guide says that too. Six devices are measured (`guide/profiles.ts`). Whoever has a phone at hand and sees a key
  elsewhere corrects `layouts.ts`.
- **When it shows:** as "Key guide" on the page of a phone, of its systems and in the sidebar, and by itself in
  an install step that needs keys (`keys` of a `person` step).
- **Whether it worked** the bus says: the guide sees a fastboot interface under any USB id.

## The step at the thumb

What starts something stays at the lower edge of the window, however long the page is (the `[bottom]`
part of the templates in `pages/`). A page has one such step, and together they are the way from the cable to the report:

| Page | Step |
| --- | --- |
| phone | Unlock the bootloader, when the bench can; else Choose a system |
| system | Continue, or the installer or page of the project |
| plan | Erase the phone and install; the reason stands above it when it cannot start |
| shared folders | Change the folders, or Make the partition; the reason stands above it when it cannot start |
| run | Cancel, or what the person at the phone has to confirm; at the end Say how it went |

The report keeps its button below the text: the person should have read it. A phone that is back on the cable
after an install has a row that leads to the report.

## Shared folders

An unlocked phone that runs has the row "Shared folders", for a phone with Linux and Android. The page has a switch for
each folder and says that these folders are not encrypted. It reads the present choice first; when that fails, the
switches show the default and the change still works, because it reads the phone again in the recovery it opens. While
the bench writes, the page has no way back and the window does not close.

Without the [partition](shared-partition.md) for these folders the page shows how much room Linux can give, and a size to
choose. It starts at 0 and the button waits: the bench suggests no size. One question follows, then the progress. When
Android could not show the folders anyway, the page says why and offers no partition. "Take away…" stands at the end of
the page with the switches, without colour, because it loses files.

Before anything else the page looks for a partition table that a change left half written: the phone answers every other
question from the table it read at its start. Then it only says not to restart the phone and offers to end the change. The
same stands there when a change failed and the phone cannot be read since. The reads run one after the other, because each
takes the lease of the phone and may restart its adb; the first one is skipped while this computer has never written a table.

When only the file system of Linux is too small, the page offers to give the rest back. Errors on this page name no
command: `PartitionChangeFailed` says how the phone is, and the page has its own words for it.

The choice is not a step of an install yet: no install of the bench keeps the system that is there. Where it would go
stands in [Android and Linux on one phone](dual-boot.md#the-folders-at-the-install-of-a-second-system).

## Fetch again

The systems page keeps its list while the bench asks the projects again. The button in the header, F5 and Ctrl+R
start it, and with Priel (`src/priel.ts`) also a pull on the list. Priel is an optional package: without it, or with
`PHONE_BENCH_PRIEL=0`, the button shows the spinner instead.

The list of phones has no such pull on purpose. It follows the cable by itself, and a pull that visibly does nothing
teaches people to distrust the gesture. The back swipe that follows the finger comes from `Adw.NavigationView`.

## To do

1. **A sheet for long choices.** Release and variant open a popover; in a narrow window a sheet from the lower edge
   is easier to reach.
2. **From phone to phone.** The app on a phone with Linux (arm64) sets up another one by cable. It needs a package
   for arm64 with `adb` and `fastboot`. What it already does (`host/src/systems/computer.ts`, not tried on a phone):
   - no install starts while the computer of the bench is below 20 % and not on power,
   - the computer stays awake during an install,
   - it says so when no phone shows up and it is the accessory on its USB-C cable. The bench does not swap the
     role itself: that needs root on the host (`/sys/class/typec/*/data_role`), and the phone has a setting for it.
