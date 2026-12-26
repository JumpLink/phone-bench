# A partition for the shared folders

A design, nothing of it is built. [`system-shared-folders`](systems.md#folders-two-systems-share) needs a partition named
`shared`. Today a person makes it by hand. This is how the bench would do it on a phone that has Linux in a partition
`linux` and Android beside it: make Linux smaller, and put `shared` into the room behind it.

It is the first time the bench writes a partition table. A mistake there can cost the phone, so the design has more
checks than steps.

## What it does

`system-shared-partition --size 20G`, the tool `system_shared_partition`, and in the app a button on the page that now says
"This phone has no shared partition".

1. **Read, before the question.** From Android with "Rooted debugging" or from an open recovery, as
   `system-shared-folders` reads: the partition table (both copies, at the start and the end of the disk) goes to this
   computer, with the size and the use of the Linux file system. Without root the bench refuses here and says how to
   get it; it does not restart a phone to be able to ask. After the yes it starts the opened recovery from memory.
2. **One question**: how large Linux is now and will be, how large `shared` will be, that the shared folders are not
   encrypted, and that Linux can be lost when the cable or the power fails in step 4.
3. **Check Linux**: `e2fsck -f`. Any error it cannot repair ends the run; nothing has changed then but the repair.
4. **Make the file system smaller**: `resize2fs` to the new size, then `e2fsck -f` again. The partition still has its old
   size, so Linux starts as before.
5. **Write the table.** `linux` keeps its number, first sector, type, name and its own GUID and only ends earlier; `shared`
   is new behind it. The bench writes the copy at the end of the disk first, reads it back, then the one at the start.
6. **Start the recovery again**, so that the kernel reads the new table. The bench compares the partitions it sees with the plan.
7. **Make the file system** in `shared` with the options both kernels can read:
   `mkfs.ext4 -L shared -m 0 -O ^orphan_file,^metadata_csum_seed -E root_owner=1023:1023`.
   Right before this it checks that the partition is the new one, by its GUID and first sector.
8. **The folders** follow with `system-shared-folders`, a run and a question of their own.

## Who changes the table

The recovery we looked at has `e2fsck`, `resize2fs` and `mke2fs`, but no `sgdisk`. Two ways:

| | For | Against |
| --- | --- | --- |
| Push a static `sgdisk` | known program | a foreign binary to build and ship; the bench sees only its text |
| **Compute the table in `core`** | pure logic with tests; the bench knows each byte before the question | we write the code for it |

**Proposal: compute it.** The change is small: one entry gets another end, one is added, and the checksums are made anew. The
code takes the two copies and the plan and returns the new bytes. A test holds the result against what `sgdisk`
makes of the same made-up disk, with sectors of 512 and of 4096 bytes. Everything else in the table stays as it was, byte by byte, and the
code checks that itself before it returns.

## When it refuses

- The model is not on a list of models where a person has tried it.
- There is a partition `shared` already, or no partition `linux`, or more than one.
- The two copies of the table differ, or a checksum is wrong. The bench does not repair a table.
- Between the end of `linux` and the next partition there is something the plan does not know.
- Linux is not a plain ext4: encrypted, btrfs or f2fs.
- Linux would have less room than `resize2fs -P` says plus a reserve (proposal: 4 GB).
- The table on the phone is not the one that was copied before the question.
- The battery is below 50 %, on the phone or on a computer without power.

## The way back

- **The saved table** lies beside the backups, with the model, the date and both sizes. The bench never deletes it.
- **When it stops after step 4**: Linux is only smaller than its partition. The same command goes on from there,
  `--undo` lets the file system grow again.
- **When it stops in step 5**: at least one copy of the table is whole. The bench writes the other from it. Whether the
  bootloader of a model starts from the copy at the end has to be tried before that model gets on the list.
- **`--undo` later** takes `shared` away and gives `linux` its old end. The files in `shared` are gone then, so it is a
  change that can lose data and asks for that. It refuses when the table has changed in any other place since.
- **What has no way back** is a power cut while `resize2fs` moves blocks. Hence the battery, the check before, and a
  sentence in the question that tells people to save their files first.

## What a person has to try first

1. Whether the recovery has what the steps need: `e2fsck`, `resize2fs` and `mke2fs` with these options.
2. Whether `linux` is free in the recovery, so that nothing has it mounted.
3. Whether the phone starts with one copy of the table broken on purpose. Only on a phone that has another way in.
4. How long `resize2fs` takes on a full Linux. The bench has to run it as a job in any case.

## In small steps

1. `core`: read, check and change a table, with tests. Nothing reaches a phone.
2. The command without a change: it shows the table, the sizes and the plan.
3. Steps 3 to 7 and `--undo`, on the simulated phone, then by a person on the one model that has been done by hand.
4. The button in the app.

At the install of a second system nothing has to be shrunk: `linux` and `shared` are cut in one go, with the code of step 1.

## To decide

1. **The table in `core` or a `sgdisk` on the phone?** Proposal: in `core`.
2. **Is a backup of Linux a condition or a recommendation?** Proposal: a recommendation in the question; the bench has no
   backup of such a Linux to check for.
3. **How large by default?** Proposal: no default. The question of the size belongs to the person; the bench shows how
   much is free.
