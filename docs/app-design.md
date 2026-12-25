# The app: phone, tablet, desktop

The rules are in [AGENTS.md](../AGENTS.md#the-app). This is what is there and what is still to do.

| Width | Layout |
| --- | --- |
| up to 640sp | one page at a time, back by button or swipe |
| above | the list of phones beside the page |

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

What starts something stays at the lower edge of the window, however long the page is (`showStep` in
`pages/bench-page.ts`). A page has one such step, and together they are the way from the cable to the report:

| Page | Step |
| --- | --- |
| phone | Unlock the bootloader, when the bench can; else Choose a system |
| system | Continue, or the installer or page of the project |
| plan | Erase the phone and install; the reason stands above it when it cannot start |
| run | Cancel, or what the person at the phone has to confirm; at the end Say how it went |

The report keeps its button below the text: the person should have read it. A phone that is back on the cable
after an install has a row that leads to the report.

## To do

1. **Priel.** A menu sheet for actions and choices in a narrow window, pull to refresh on the list of phones and
   on the systems, the back swipe that follows the finger. Desktop and a missing library keep today's widgets.
2. **From phone to phone.** The app on a phone with Linux (arm64) sets up another one by cable. It needs:
   - a package for arm64 with `adb` and `fastboot`,
   - the USB host role: two phones on one USB-C cable agree on who is the host, and it can be the wrong one.
     Linux shows it in `/sys/class/typec/*/data_role`; the app has to say so and offer to swap it,
   - enough power: the host's battery feeds the other phone, so check both batteries first,
   - no suspend while an install runs.

Neither of the two has been tried on a phone yet.
