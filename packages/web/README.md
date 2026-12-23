# @phone-bench/web

The phone-bench page in the browser: the same protocols as the CLI, over the
browser's own `navigator.usb` instead of `@gjsify/webusb`. The first flow is
Switch RCM payload injection.

The page is static HTML plus one bundled script. It reuses `@phone-bench/core`:
the envelope, the chunked upload and the target constants are the core's, and
the page only supplies the WebUSB transfers and the UI.

## Build, serve, open

```sh
npm run build -w @phone-bench/web     # dist/index.html and dist/app.js
python3 -m http.server 8080 --directory packages/web/dist
```

Open <http://localhost:8080/> in Chromium or Chrome. WebUSB needs a secure
context; `localhost` counts, `file://` does not. A remote host needs https.

On Linux, Chromium can only open the console if the kernel grants access to the
USB device; the rule that does it is printed by `phone-bench switch udev-rule`
(install it as a file in `/etc/udev/rules.d/` and reload udev).

## The RCM flow

1. Put the Switch into RCM mode: a jig (or a wire) on the right Joy-Con rail,
   hold **Volume +**, then press **Power** once. The screen stays black.
2. Connect it with a USB-C data cable.
3. Click **Connect a Switch in RCM mode** and pick the `0955:7321` device.
4. Choose a `.bin` payload (for example hekate or fusee); the page shows its
   size and SHA-256.
5. Click **Inject payload**. If it worked the console restarts into the
   payload; if it stays in RCM mode, it did not.

Chromium remembers the permission for a device, but a Switch in RCM mode has
no serial number, so the permission may not survive a re-enumeration: connect
it again if it disappears after a restart. The page shows the device state it
actually has, never a guessed one.

## Structure

- `src/flows.ts` - the `Flow` interface and `FLOWS`, the list the page renders.
- `src/flows/switch-rcm.ts` - the first flow: device picker, payload file,
  progress.
- `src/usb.ts` - the WebUSB shapes the page uses, the RCM device filter and the
  console state texts.
- `src/rcm.ts` - the core's `RcmConnection` over a browser `USBDevice`.
- `src/i18n.ts`, `src/locales/de.ts` - the German catalogue. The browser has no
  GJS gettext, so the catalogue is a typed record; strings still go through the
  core's `_()` with English msgids, and `t()` refuses a msgid without a German
  entry at compile time.

A second flow is a new file under `src/flows/` plus one line in `FLOWS`; the
page and the other flows stay untouched.

## Tests

```sh
npm test -w @phone-bench/web </dev/null
```

They run under GJS and cover the pure parts: the device filter, the console
state and its German texts, and the RCM connection over a fake WebUSB device.
