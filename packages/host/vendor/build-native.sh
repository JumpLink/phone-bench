#!/bin/sh
# Builds the native USB backend that @gjsify/webusb loads.
# Needs meson, a C compiler, glib2-devel and gobject-introspection-devel.
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
src="$here/webusb-native"
meson setup "$src/build" "$src" --reconfigure >/dev/null 2>&1 || meson setup "$src/build" "$src"
meson compile -C "$src/build"
