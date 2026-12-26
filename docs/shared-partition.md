# A partition for the shared folders

Built, and tried on a simulated phone only (`host/src/systems/partition-change.ts`).
[`system-shared-folders`](systems.md#folders-two-systems-share) needs a partition named
`shared`. This is how the bench makes it on a phone that has Linux in a partition `linux` and Android beside it: make Linux smaller, and put `shared` into the room behind it.

It is the first time the bench writes a partition table. A mistake there can cost the phone, so the design has more
checks than steps.

## What it does

`system-shared-partition --size 20G`, the tool `system_change_shared_partition`, and in the app the page "Shared folders".

1. **Read, before the question.** From Android with "Rooted debugging" or from an open recovery, as
   `system-shared-folders` reads: the partition table (both copies, at the start and the end of the disk) goes to this
   computer, with the size and the use of the Linux file system. Without root the bench refuses here and says how to
   get it; it does not restart a phone to be able to ask. After the yes it starts the opened recovery from memory.
2. **One question**: how large Linux is now and will be, how large `shared` will be, that the shared folders are not
   encrypted, and that Linux can be lost when the power fails in step 5. It recommends a backup of Linux first.
3. **Set the clock of the phone** from the computer (`date @SECONDS`). The recovery's own clock is wrong, and `resize2fs`
   compares two times: a check that seems older than the last mount counts for nothing, and it asks for `e2fsck` again.
4. **Check Linux**: `e2fsck -f`. Any error it cannot repair ends the run; nothing has changed then but the repair.
5. **Make the file system smaller**: `resize2fs` to the new size, then `e2fsck -f` again. The partition still has its old
   size, so Linux starts as before.
6. **Write the table.** `linux` keeps its number, first sector, type, name and its own GUID and only ends earlier; `shared`
   is new behind it, starts at a whole MiB and ends where `linux` ended. The bench
   writes the copy at the end of the disk first, reads it back, then the one at the start, and reads both back once more
   before anything restarts. When that fails it puts the old table back.
7. **Start the recovery again**, so that the kernel reads the new table. The bench compares the partitions it sees with the plan.
8. **Make the file system** in `shared` with the options both kernels can read:
   `mkfs.ext4 -L shared -m 0 -O ^orphan_file,^metadata_csum_seed -E root_owner=1023:1023`.
   Right before this it checks that the partition is the new one, by its GUID and first sector.
9. **The folders** follow with `system-shared-folders`, a run and a question of their own.

## Who changes the table

The recovery we looked at has `e2fsck`, `resize2fs` and `mke2fs`, but no `sgdisk`. There were two ways:

| | For | Against |
| --- | --- | --- |
| Push a static `sgdisk` | known program | a foreign binary to build and ship; the bench sees only its text |
| **Compute the table in `core`** | pure logic with tests; the bench knows each byte before the question | we write the code for it |

**Decided: the bench computes it.** The change is small: one entry gets another end, one is added, and the checksums are made anew. The
code takes the two copies and the plan and returns the new bytes. A test holds the result against what `sgdisk`
and `sfdisk` make of the same made-up disk, with sectors of 512 bytes, and for 4096 against `sfdisk` alone: `sgdisk` reads every
file as a disk with 512. Everything else in the table stays as it was, byte by byte, and the
code checks that itself before it returns.

## When it refuses

- The model is not on a list of models where a person has tried it.
- There is a partition `shared` already, or no partition `linux`, or more than one.
- The two copies of the table differ, or a checksum is wrong. The bench does not repair a table.
- Linux is not a plain ext4: encrypted, btrfs or f2fs.
- Linux would have less room than `resize2fs -P` says or its own count of used blocks says, plus a reserve of 4 GiB.
- The table on the phone is not the one that was copied before the question.
- The battery is below 50 %, on the phone or on a computer without power.

## The way back

- **The saved table** lies beside the backups, with the model, the date and both sizes. The bench never deletes it.
- **When it stops after step 5**: Linux is only smaller than its partition. The same command goes on from there,
  `--undo` lets the file system grow again.
- **When it stops in step 6**: at least one copy of the table is whole, and the phone still runs its recovery, so the
  bench puts the old table back at once. When that fails too, the error says not to restart, and `--undo` writes the other
  copy from the saved table. Whether a phone starts with a broken first copy is unknown, and trying it is
  not worth the danger. The design does not count on it: the phone does not restart before both copies are read back.
- **`--undo` later** takes `shared` away and gives `linux` its old end. The files in `shared` are gone then, so it is a
  change that can lose data and asks for that. It works out the
  table from the one on the phone, so it also takes away a partition a person made by hand, and leaves every other
  change alone. It refuses when `shared` does not lie right behind `linux`.
- **What has no way back** is a power cut while `resize2fs` moves blocks. Hence the battery, the check before, and a
  sentence in the question that tells people to save their files first.

## What we know from doing it by hand

On the Mi 10T Pro with the recovery of LineageOS 24.0, December 2026:

- It has `e2fsck`, `resize2fs` and `mke2fs` with the options above, and it does not mount `linux`.
- Its clock is wrong; without step 3 `resize2fs` refuses right after `e2fsck`.
- It has to start again before it sees the new partition.

Read from the same recovery, without a change:

- All programs of the change are there: `e2fsck`, `resize2fs` and `mke2fs` (1.47.2), `setsid`, `pidof`, `sha256sum`, `dd`
  and `tail`.
- `setsid sh -c "…; echo $? > file"` from `adb shell` writes the status of the program.
- The charge of the battery can be read. The clock says July 1970.
- `linux` and `shared` are not mounted, and nothing is mapped on top of them.

Not known yet: how long `resize2fs` takes on a full Linux. The bench has to run it as a job in any case.

## What is built

1. `core/src/systems/partition-table.ts` reads, checks and changes a table, and says what to write in which order.
2. `system-shared-partition` shows the table and the sizes. With `--size 20G` it makes the partition, with `--dry-run` too it
   only shows the plan. It shows both for any model, but writes only on one a person has tried: the Mi 10T Pro.
3. `--undo` takes the partition away. **Run `--undo --dry-run` first**: it shows how large Linux gets, what is lost and whether an
   earlier change broke off. It changes nothing and needs no recovery image. Over MCP this is `system_shared_partition` with
   `undo`, and both changes are `system_change_shared_partition`.
4. In the app the page "Shared folders" makes the partition, and takes it away. [How it looks](app-design.md#shared-folders).

**Right before the table is written** the bench reads both ends of the disk again. It goes on only when every byte outside the
partitions is the one from before the question. It also looks again whether something uses `linux` or `shared`: the mounts, by
the number of the device, and what is mapped on top of them.

**The programs on the file system belong to no shell of the cable** (`setsid`). When the cable is pulled they go on, and the
bench asks for their end again until the phone answers.

At the install of a second system nothing has to be shrunk: `linux` and `shared` are cut in one go, with the code of step 1.

## Decided

1. **`core` computes the table.** No `sgdisk` goes to the phone.
2. **A backup of Linux is a recommendation** in the question and no condition. The bench has no backup of such a Linux to
   check for.
3. **No default size.** The bench shows what is free and what Linux uses, and the person names the size.
