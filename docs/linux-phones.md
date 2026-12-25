# Linux phones: backup and restore

`linux-snapshot`, `linux-restore` and `linux-keyring` back up and restore a Debian-based Linux
phone over SSH (key auth). The MCP tools `linux_snapshot`, `linux_restore` and `linux_keyring` do
the same; the first two are background jobs. Every step holds the lease named by `--device`, and
`--dry-run` prints the plan.

The MCP tools take only the device name. The phone's host and password files come from
`~/.config/phone-bench/linux-phones.json`, a file of yours that nobody else may change. An agent can
then neither name another host nor send another file there as a password:

```json
{"fajita": {"host": "user@phone.local", "sudo_password_file": "/abs/path/pw",
            "old_password_file": "/abs/path/old-pw", "new_password_file": "/abs/path/new-pw"}}
```

Only `host` is required; `host_key_fingerprint` is the key a new phone may show, `sudo_password_file` falls back to `$SUDO_PW_FILE`, and `linux_keyring`
needs `old_password_file`.

```
phone-bench linux-snapshot --host user@phone.local --device fajita /abs/path/new-snapshot
phone-bench linux-restore  --host user@phone.local --device fajita /abs/path/new-snapshot
phone-bench linux-keyring  --host user@phone.local --device fajita --old-password-file FILE
```

- The sudo password is read from a file of mode 600 that holds one line (`--sudo-password-file` or
  `$SUDO_PW_FILE`) and goes to sudo's stdin only.
- The phone's SSH host key is stored on first contact in `~/.config/phone-bench/known_hosts.d/<device>`,
  under the name `phone-bench-<device>`. A changed key is refused. After a reinstall, read the new
  fingerprint on the phone (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`) and pass
  `--accept-new-host-key --host-key-fingerprint SHA256:...` once. The new key is checked in a scratch
  file first; on a mismatch the stored one stays. The MCP tools trust no key on first contact: a phone
  they do not know yet needs `"host_key_fingerprint": "SHA256:..."` in its `linux-phones.json`
  entry and `accept_new_host_key`. The caller never names the key, and a mismatch does not tell it
  which key the phone shows. A restore adds the host keys it puts back, so
  the phone is still known after sshd restarts.
- A snapshot is a new directory: `home.tar` (without caches, npm, user Flatpaks and the trash),
  `system.tar`, `packages.json` (each package from outside apt with its source), `flatpaks.json`,
  `units.txt`, `counts.txt`, `snapshot.json` and `MANIFEST.sha256`. It holds private data.
- A restore must be confirmed with `RESTORE <device> <manifest id>`: `--dry-run` (MCP: `dry_run`)
  prints it, and the real run takes it as `--confirm` (MCP: `confirm`) or asks for it at a terminal.
  Another snapshot or another phone needs another confirmation.
- A restore checks the manifest, keeps the phone awake, puts the files, packages, Flatpaks and user
  units back and compares the file counts. `login.keyring` lands as `atollrestored.keyring`.
- `linux-keyring` gives that copy the new password through the running keyring daemon, then replaces
  `login.keyring`. Log in on the phone first.
- `--sources FILE` adds sources for packages from outside apt:
  `{"name": {"type": "github-release", "repo": "...", "asset": "..._{version}_{arch}.deb"}}` or
  `{"type": "url", "url": "..."}`, each with an optional `sha256`. A deb is installed only when a
  pinned `sha256` or one the source publishes (`FILE.sha256` or `SHA256SUMS`) matches, and a plain
  `http://` URL needs a pinned one; a redirect from https to http is refused. An entry in `--sources`
  wins over the source the snapshot recorded. `--allow-unverified-packages` installs a deb without
  any checksum and reports it; the MCP tools have no such switch.
