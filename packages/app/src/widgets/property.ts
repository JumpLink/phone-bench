// The one kind of property the widgets of the app have.

import GObject from 'gi://GObject?version=2.0';

/** A text that a template sets or binds to. */
export const textProperty = (name: string, preset = ''): GObject.ParamSpec<string> =>
    GObject.ParamSpec.string(name, null, null, GObject.ParamFlags.READWRITE, preset);
