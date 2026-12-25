# The app: phone, tablet, desktop

The rules are in [AGENTS.md](../AGENTS.md#the-app). This is what is there and what is still to do.

| Width | Layout |
| --- | --- |
| up to 640sp | one page at a time, back by button or swipe |
| above | the list of phones beside the page |

## To do

1. **Priel.** A menu sheet for actions and choices in a narrow window, pull to refresh on the list of phones and
   on the systems, the back swipe that follows the finger. Desktop and a missing library keep today's widgets.
2. **The big step at the thumb.** The button that starts something stays at the lower edge of the window
   (a bottom bar), not at the end of a long page.
3. **One path instead of pages to look for:** connect, unlock, choose a system, install, report. The page of the
   phone shows the next step as its one large button.
4. **From phone to phone.** The app on a phone with Linux (arm64) sets up another one by cable. It needs:
   - a package for arm64 with `adb` and `fastboot`,
   - the USB host role: two phones on one USB-C cable agree on who is the host, and it can be the wrong one.
     Linux shows it in `/sys/class/typec/*/data_role`; the app has to say so and offer to swap it,
   - enough power: the host's battery feeds the other phone, so check both batteries first,
   - no suspend while an install runs.

None of the four has been tried on a phone yet.
