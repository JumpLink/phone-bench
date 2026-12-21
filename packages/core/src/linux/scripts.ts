// The scripts that run on the phone. They are embedded, so the phone needs
// nothing but sh and coreutils (the keyring step also python3 with gi).
//
// THE BYTES ARE THE CONTRACT. They are those of the Python prototype, and
// linux.spec.ts pins them: a snapshot's counts are only comparable when both
// sides counted with the same script.

/** Counts the files of each group. Run with `sh -c SCRIPT sh ROOT HOME`, `EXCLUDE_LIST` in the environment. */
export const COUNTS_SCRIPT = `
root=\${1:-/}
h=\${2:-$root/home/user}
c() { printf '%s %s\\n' "$1" "$(find $2 -type f 2> /dev/null | wc -l)"; }
c nm-connections "$root/etc/NetworkManager/system-connections"
c ssh-host-keys "$root/etc/ssh/ssh_host_*_key"
c bluetooth-files "$root/var/lib/bluetooth"
c accountsservice "$root/var/lib/AccountsService"
c keyrings "$h/.local/share/keyrings"
c online-accounts "$h/.config/goa-1.0/accounts.conf"
n=$(grep -c '^\\[Account ' "$h/.config/goa-1.0/accounts.conf" 2> /dev/null) || n=0
printf 'goa-accounts %s\\n' "$n"
c pictures "$h/Pictures"
c videos "$h/Videos"
c evolution "$h/.local/share/evolution"
c firefox "$h/.mozilla $h/.config/mozilla"
set --
oldifs=$IFS
IFS='
'
for e in \${EXCLUDE_LIST:-}; do
	[ -n "$e" ] && set -- "$@" -path "$h/$(echo "$e" | sed 's#^/##; s#/$##')" -prune -o
done
IFS=$oldifs
printf 'home-files %s\\n' "$(find "$h" "$@" -type f -print 2> /dev/null | wc -l)"
`;

/**
 * Puts the system files back.
 *
 * The tar is unpacked into a staging directory; only the paths named here are
 * copied into ROOT, each with its owner and mode. It is never unpacked into
 * ROOT itself. Not restored: apt sources and pins, systemd units, fstab, gdm
 * and /etc/default (the new image brings its own).
 */
export const RESTORE_SYSTEM_SCRIPT = `
set -eu
tarf=\${1:?SYSTEM.tar}
root=\${2:-/}
[ "$(id -u)" = 0 ] || { echo "restore-system: run as root" >&2; exit 1; }
st=$(mktemp -d /var/tmp/phone-bench-restore.XXXXXX)
trap 'rm -rf "$st"' EXIT
tar -xpf "$tarf" -C "$st" --numeric-owner
n=0
put() {
	[ -f "$st/$1" ] || return 0
	mkdir -p "$(dirname "$root/$1")"
	install -o 0 -g 0 -m "$2" "$st/$1" "$root/$1"
	n=$((n + 1))
}
putdir() {
	[ -d "$st/$1" ] || return 0
	mkdir -p "$root/$1"
	cp -a "$st/$1/." "$root/$1/"
	n=$((n + $(find "$st/$1" -type f | wc -l)))
}
for f in "$st"/etc/NetworkManager/system-connections/*; do
	[ -f "$f" ] && put "etc/NetworkManager/system-connections/\${f##*/}" 600
done
for f in "$st"/etc/ssh/ssh_host_*_key; do [ -f "$f" ] && put "etc/ssh/\${f##*/}" 600; done
for f in "$st"/etc/ssh/ssh_host_*_key.pub; do [ -f "$f" ] && put "etc/ssh/\${f##*/}" 644; done
put etc/hostname 644
putdir var/lib/bluetooth
putdir var/lib/AccountsService
echo "restore-system: $n files into $root"
`;

/**
 * Gives the restored login keyring the new password.
 *
 * The running keyring daemon has loaded the restored keyring (old password) as
 * the collection "atollrestored". It gets the new password through the daemon
 * (ChangeWithMasterPassword), then replaces login.keyring on disk, which the
 * daemon reloads with the master password it holds for the login collection.
 * The daemon is never restarted and never asked to unlock. stdin: old
 * password, new password.
 */
export const KEYRING_SCRIPT = `
import os, sys, time

import gi
gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib

BUS, SERVICE = "org.freedesktop.secrets", "/org/freedesktop/secrets"
LOGIN = SERVICE + "/collection/login"
S_SERVICE, S_COLL = "org.freedesktop.Secret.Service", "org.freedesktop.Secret.Collection"
GNOME = "org.gnome.keyring.InternalUnsupportedGuiltRiddenInterface"
NAME = "atollrestored"
old = sys.stdin.readline().rstrip("\\n").encode()
new = sys.stdin.readline().rstrip("\\n").encode()
if not old or not new:
    sys.exit("two passwords on stdin")
bus = Gio.bus_get_sync(Gio.BusType.SESSION)


def call(path, iface, method, args=None):
    return bus.call_sync(BUS, path, iface, method, args, None, Gio.DBusCallFlags.NONE, -1, None).unpack()


def prop(path, iface, name):
    return call(path, "org.freedesktop.DBus.Properties", "Get", GLib.Variant("(ss)", (iface, name)))[0]


def count(prefix):
    unlocked, locked = call(SERVICE, S_SERVICE, "SearchItems", GLib.Variant("(a{ss})", ({},)))
    return (sum(p.startswith(prefix + "/") for p in unlocked), sum(p.startswith(prefix + "/") for p in locked))


kdir = os.path.expanduser("~/.local/share/keyrings")
path = SERVICE + "/collection/" + NAME
src = os.path.join(kdir, NAME + ".keyring")
if path not in prop(SERVICE, S_SERVICE, "Collections"):
    sys.exit("the keyring daemon has not loaded the restored keyring; log out and in once, nothing is restarted here")
if prop(LOGIN, S_COLL, "Locked"):
    sys.exit("the login keyring is locked; log in on the phone first")
session = call(SERVICE, S_SERVICE, "OpenSession", GLib.Variant("(sv)", ("plain", GLib.Variant("s", ""))))[1]
secret = lambda value: GLib.Variant("(oayays)", (session, b"", value, "text/plain"))
print("restored copy (unlocked, locked):", count(path), "login:", count(LOGIN))
m0 = os.stat(src).st_mtime_ns
call(SERVICE, GNOME, "ChangeWithMasterPassword", GLib.Variant.new_tuple(GLib.Variant("o", path), secret(old), secret(new)))
for _ in range(20):
    if os.stat(src).st_mtime_ns != m0:
        break
    time.sleep(0.5)
else:
    sys.exit("the copy was not rewritten; login.keyring left as it is")
print("copy rewritten with the new password")
tmp = os.path.join(kdir, ".login.keyring.swap")
with open(src, "rb") as f, open(tmp, "wb") as g:
    g.write(f.read())
    g.flush()
    os.fsync(g.fileno())
os.chmod(tmp, 0o600)
os.rename(tmp, os.path.join(kdir, "login.keyring"))
os.unlink(src)
for _ in range(20):
    time.sleep(0.5)
    if count(LOGIN)[0] or count(LOGIN)[1]:
        break
print("login now (unlocked, locked):", count(LOGIN), "login Locked:", prop(LOGIN, S_COLL, "Locked"))
print("copy gone from the service:", path not in prop(SERVICE, S_SERVICE, "Collections"))
`;
