// The one question before the bench erases something, as a dialog.

import Adw from 'gi://Adw?version=1';
import type Gtk from 'gi://Gtk?version=4.0';

import { _ } from '@phone-bench/core';
import type { Question } from '@phone-bench/core';

/** Runs `yes` only when the person says so; Escape and Enter mean no. */
export function ask(
    { title, consequences, yes }: Question,
    parent: Gtk.Widget,
    onYes: () => void,
): Adw.AlertDialog {
    const dialog = new Adw.AlertDialog({
        heading: title,
        body: consequences.join('\n\n'),
        closeResponse: 'no',
        defaultResponse: 'no',
        preferWideLayout: true,
    });
    dialog.add_response('no', _('Cancel'));
    dialog.add_response('yes', yes);
    dialog.set_response_appearance('yes', Adw.ResponseAppearance.DESTRUCTIVE);
    dialog.connect('response', (_dialog, response) => {
        if (response === 'yes') onYes();
    });
    dialog.present(parent);
    return dialog;
}
