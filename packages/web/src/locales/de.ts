// The German catalogue of the web page.
//
// The browser has no GJS gettext, so the catalogue is a plain record that
// i18n.ts hands to the core's translator. The keys are the English msgids:
// `keyof typeof de` is the MessageId that `t()` accepts, so a string without
// a German entry cannot be called at all. Entries shared with the CLI keep
// the CLI's German wording.

export const de = {
    // The page
    'Devices on the bench, driven from the browser over WebUSB.':
        'Geräte auf der Werkbank, über WebUSB aus dem Browser gesteuert.',
    Language: 'Sprache',

    // The console state
    'WebUSB is not available in this browser. Use Chromium or Chrome in a secure context (https or localhost).':
        'WebUSB ist in diesem Browser nicht verfügbar. Nutze Chromium oder Chrome in einem sicheren Kontext (https oder localhost).',
    'No console connected.': 'Keine Konsole verbunden.',
    'Connected: Nintendo Switch in RCM mode ({usb}).': 'Verbunden: Nintendo Switch im RCM-Modus ({usb}).',
    'The connected device is not in RCM mode ({usb}). Put the Switch into RCM mode and connect it again.':
        'Das verbundene Gerät ist nicht im RCM-Modus ({usb}). Bring die Switch in den RCM-Modus und verbinde sie erneut.',
    'Chromium remembers your permission for this console. A Switch in RCM mode has no serial number, so the permission may not survive a re-enumeration: connect it again if it disappears.':
        'Chromium merkt sich die Berechtigung für diese Konsole. Eine Switch im RCM-Modus hat keine Seriennummer, deshalb übersteht die Berechtigung eine erneute Enumeration vielleicht nicht: Verbinde sie erneut, wenn sie verschwindet.',

    // The RCM flow
    'Switch RCM payload injection': 'RCM-Payload auf die Switch spielen',
    'Uploads a payload to a Nintendo Switch in RCM mode over WebUSB.':
        'Lädt einen Payload über WebUSB auf eine Nintendo Switch im RCM-Modus.',
    Console: 'Konsole',
    'Connect a Switch in RCM mode': 'Switch im RCM-Modus verbinden',
    'RCM console {number} ({usb})': 'RCM-Konsole {number} ({usb})',
    Payload: 'Payload',
    'Payload file (.bin)': 'Payload-Datei (.bin)',
    'Inject payload': 'Payload senden',
    '{name}: {size} bytes, SHA-256 {sha256}': '{name}: {size} Bytes, SHA-256 {sha256}',
    'The payload is {size} bytes; the limit is {limit} bytes.':
        'Der Payload hat {size} Bytes; das Limit liegt bei {limit} Bytes.',
    'Reading the payload failed: {error}': 'Payload konnte nicht gelesen werden: {error}',
    'Connecting failed: {error}': 'Verbinden fehlgeschlagen: {error}',
    'Injection failed: {error}': 'Senden fehlgeschlagen: {error}',
    'Payload sent ({chunks} chunks, {bytes} bytes). If the injection worked, the console restarts; if it stays in RCM mode, it did not.':
        'Payload gesendet ({chunks} Blöcke, {bytes} Bytes). Wenn es geklappt hat, startet die Konsole neu; bleibt sie im RCM-Modus, hat es nicht geklappt.',

    // The upload
    'Reading the device ID…': 'Geräte-ID wird gelesen …',
    'Uploading chunk {done} of {total}…': 'Block {done} von {total} wird übertragen …',
    'Triggering the payload…': 'Payload wird ausgelöst …',
    'The selected device is not a Nintendo Switch in RCM mode.':
        'Das ausgewählte Gerät ist keine Nintendo Switch im RCM-Modus.',

    // Errors of the RCM connection and of the core protocol, as the CLI words them
    'cannot claim the RCM USB interface: {error}':
        'die RCM-USB-Schnittstelle kann nicht belegt werden: {error}',
    'RCM USB transfer failed: {status}': 'RCM-USB-Übertragung fehlgeschlagen: {status}',
    'RCM returned a short device ID: {got} of 16 bytes':
        'RCM lieferte eine zu kurze Geräte-ID: {got} von 16 Bytes',
    'RCM chunks must contain 1 to 4096 bytes': 'RCM-Blöcke müssen 1 bis 4096 Bytes enthalten',
    'short RCM write: {written} of {size} bytes': 'Zu kurzer RCM-Schreibvorgang: {written} von {size} Bytes',
    'invalid RCM stack-copy length: {length}': 'ungültige RCM-Stack-Kopierlänge: {length}',
    'payload is empty': 'Payload ist leer',
    'payload is {size} bytes; the workbench limit is {limit} bytes':
        'Payload hat {size} Bytes; das Workbench-Limit liegt bei {limit} Bytes',
    'the embedded RCM relocator has the wrong size':
        'Die eingebettete RCM-Relocator-Routine hat die falsche Größe',
    'the embedded RCM relocator failed its checksum':
        'Die Prüfsumme der eingebetteten RCM-Relocator-Routine stimmt nicht',
    'the RCM relocator overlaps the final payload area':
        'Der RCM-Relocator überlappt den endgültigen Payload-Bereich',
    'the padded RCM envelope exceeds the workbench limit':
        'Das aufgefüllte RCM-Paket überschreitet das Workbench-Limit',
    'internal RCM envelope is not chunk aligned': 'Internes RCM-Paket ist nicht auf Blockgröße ausgerichtet',
} as const satisfies Record<string, string>;
