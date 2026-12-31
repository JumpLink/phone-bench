# AGENTS.md

`phone-bench` drives phones and consoles on the bench: a CLI and an MCP server, TypeScript on GJS
through gjsify. **This repository is public.** No serial numbers, IPs, account names, private paths
or real phone numbers in code, tests, commits or PRs.

## Layout

| Package | Holds | Must not |
|---|---|---|
| `packages/core` | protocols and pure logic, on WebUSB and web APIs | import `gi://` or `node:` |
| `packages/host` | everything that touches the machine: sysfs, files, processes, network, leases, jobs | print, or read the command line |
| `packages/cli` | `commands/<domain>.ts` (the CLI) and `mcp/tools/<domain>.ts` (the tools), both thin | hold device logic |

A command and a tool for the same action call the same host function and return the same record.

## Shared parts: use these, do not write a second one

- Errors: `BenchError` (exit 1), `UsageError` (2), `LeaseBusy` (75) from core. A domain error extends
  `BenchError`. An expected failure never prints a trace.
- `host/program.ts` `runProgram` for programs; secrets go in on stdin, never in argv.
- `host/lease.ts` `withLease` around everything that changes a device. It is the same flock as
  `phone-lease`, so other agents see it.
- `host/jobs.ts` `startJob` for work longer than one MCP call. Register the worker in
  `cli/src/commands/job.ts`.
- `host/private-files.ts` for config, cache and data paths and for 0600 files.
- `host/sysfs-usb.ts` for the port of a USB device and the WebUSB device behind it.
- `cli/src/command.ts` `command({name, describe, positionals, options, run})`; `run` returns the exit code.

## Rules

- **Texts for a person** go through `_()`, with `fmt(_('… {name}'), { name })` for values; English
  msgids. Call `_()` when the text is built, not at module level in core or host. MCP tool
  descriptions and logs stay plain English. `npm run i18n:extract -w @phone-bench/cli` refreshes the
  catalogue; `check:i18n` fails on a missing German translation.
- **Seams are parameters** (a runner, a transport, a clock, a fake device) with the real one as the
  default. Tests never reach the network, a real device or the real config directory.
- **A tool that changes something** has `readOnly: false`; one that can lose data also has
  `destructive: true` and asks for a confirmation the caller had to read first. Where a person is, that is one yes/no question
  that names the consequences (`core/src/questions.ts`: terminal, MCP client, app dialog), never a phrase
  to type. Only `xiaomi_unlock` unlocks a
  bootloader; no install does.
- Comments say why, in active voice and short sentences. No comment repeats the code.

## Sensible Dateien — delegieren, nicht inline lesen

Diese Dateien enthalten die Byte- und USB-Sequenzen der Bootrom-Exploit- und Boot-Chain-Logik.
Die Sequenzen arbeiten nur im RAM; nichts wird auf das Gerät geschrieben. Es ist legitime
Homebrew- und Porting-Arbeit am eigenen Gerät.

Änderungen an ihnen bitte an eine Subsession mit einem Nicht-Claude-Modell geben und die Dateien
nicht inline öffnen oder lesen.

Betroffene Dateien:

- `packages/core/src/boot-chain.ts` — Boot-Chain-Stufen, syringe-limera1n-Chunks und die
  kombinierte iBSS-Session
- `packages/core/src/apple-pwn.ts` — ipwndfu-limera1n-Anfragesequenz
- `packages/core/src/shatter.ts` — SHAtter-Anfragesequenz
- `packages/core/src/dfu-connection.ts` — DFU-Kontroll-/Vendor-Transfers und Image-Validierung
- `packages/core/src/apple-dfu.ts` — Payload-/Shellcode-Builder, Adressen, Pins und Requests
- `packages/host/src/syringe.ts` — assembliert syringe's limera1n-Payload aus dem Quelltext
- `packages/host/src/apple-pwn.ts` — lädt Shellcode/Payloads und orchestriert die Exploit-Läufe
- Payload-Binärdateien (shatter, limera1n, syringe, openiboot): Derzeit liegt kein `payloads/`-
  Verzeichnis im Repo; die Dateien liegen zur Laufzeit unter
  `$XDG_DATA_HOME/phone-bench/apple/payloads/`. Auch diese Binärdaten nicht inline lesen, und
  falls ein `payloads/`-Verzeichnis im Repo auftaucht, gilt dieselbe Regel.

Typen und Interfaces dürfen gelesen werden; wo sie in einer markierten Datei liegen, beschränke
das Lesen auf die Typdeklarationen. Der Filter reagiert auf Inhalt, nicht auf den Pfad — die
Regel ist also eine Routing-Regel für den Agenten.

## Checks

`npm run build && npm run check && npm run lint && npm run format:check && npm test </dev/null`

`npm run check:i18n -w @phone-bench/cli` checks the catalogues. It is a step of its own, so a branch can
leave the translation to a later pass.

Tests run under GJS. A single package: `npm test -w @phone-bench/host </dev/null`.

The host suite runs in three processes side by side (`packages/host/dev/test.mjs`). A new spec file goes into `SUITES` and
into one of the `PARTS` in `packages/host/src/test.mts`; the run fails when it is in none or in two. Only one part, after
a build: `PHONE_BENCH_TEST_PART=2/3 npx gjsify run test.mjs` in `packages/host`, without the variable all in one process.

## The app

- **Phone first.** Design each page for a window 360 wide and a thumb, then let it grow: one column on a
  phone, list and page side by side on a tablet and a desktop. Look at 360x720, 800x1100 and 1280x800
  before a page is done. The app also has to run on a phone with Linux that sets up another one by cable.
- It follows the GNOME HIG. Patterns that people know from iOS and Android are welcome where libadwaita has
  none: Priel (`@atoll-os/priel`) comes first for them, and stays optional, so the app starts without it.
- **The layout of a page or widget is a Blueprint template** (`x.blp` beside `x.ts`), with `_("…")` for texts and no
  logic. Code makes only what comes from data.
- **One app for the desktop and the browser** (the browser is on its way, through gjsify). `src/platform.ts` alone
  calls `@phone-bench/host`; other files import only types from it.
- `docs/app-design.md` says what comes next.
