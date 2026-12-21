// The HTC One M7. Only m7_status is read-only. m7_console, m7_restart and
// m7_flash_boot can lose data on the phone; m7_flash_boot names the image by
// its SHA-256, which is the confirmation it asks for. m7_pstore only writes a
// new host directory and m7_netroot only starts or stops a host export.

import {
    M7_RESTARTS,
    NETROOT_ACTIONS,
    m7Console,
    m7FlashBoot,
    m7Netroot,
    m7Pstore,
    m7Restart,
    m7Status,
} from '@phone-bench/host';
import type { M7Restart, NetrootAction } from '@phone-bench/host';

import { schema } from '../tool.js';
import type { Tool } from '../tool.js';

export const m7Tools: readonly Tool[] = [
    {
        name: 'm7_status',
        description:
            "Where the HTC One M7 is: linux (its USB gadget, with the console tty), fastboot (HBOOT), qdl (Qualcomm emergency loader, not attributable) or absent; plus who leases it and the host's NFS export of its network root.",
        inputSchema: schema(),
        readOnly: true,
        handler: () => m7Status(),
    },
    {
        name: 'm7_console',
        description:
            "Run one shell command as root on the M7's USB console (initramfs ash or, after the handover, the getty's bash) and return its output and exit code. Waits out the host's ModemManager, which holds a fresh tty for ~30 s.",
        inputSchema: schema(
            { command: { type: 'string' }, timeout: { type: 'number', description: 'seconds, default 30' } },
            ['command'],
        ),
        readOnly: false,
        // Any command runs as root, so it can delete anything on the phone.
        destructive: true,
        handler: (args) => m7Console(String(args.command), Number(args.timeout) || undefined),
    },
    {
        name: 'm7_restart',
        description:
            "Restart the M7 and follow its USB state until Linux is back. how=crash: SysRq crash from Linux, which panic=5 restarts into Linux in ~14 s and records in the pstore (a clean reboot lands in QDL on this bootloader). how=bootloader: the same crash with HBOOT's bootloader reason set in IMEM first, so the phone stops in fastboot without a key press (~90 s; wait_seconds should allow 150). how=fastboot_reboot: `fastboot reboot` from HBOOT, which has ended in Linux, HBOOT or QDL; the result says which.",
        inputSchema: schema(
            {
                how: { type: 'string', enum: M7_RESTARTS },
                wait_seconds: { type: 'number', description: 'default 120' },
            },
            ['how'],
        ),
        readOnly: false,
        // A crash restart drops whatever the phone had not written yet.
        destructive: true,
        handler: (args) => m7Restart(args.how as M7Restart, Number(args.wait_seconds) || undefined),
    },
    {
        name: 'm7_pstore',
        description:
            "Copy the M7's pstore records (the last crashed or restarted boot) into a new, empty host directory over the console, each checked against the phone's SHA-256; returns names, sizes and the panic line.",
        inputSchema: schema({ host_dir: { type: 'string', description: 'absolute, new or empty' } }, [
            'host_dir',
        ]),
        readOnly: false,
        handler: (args) => m7Pstore(String(args.host_dir)),
    },
    {
        name: 'm7_netroot',
        description:
            "Start, stop or report the host's NFS export of the M7 network root (linux-m7 tools/m7/netroot/export.sh). Stopping it breaks a handover crash loop: the next boot's mount fails and the initramfs keeps its shell.",
        inputSchema: schema({ action: { type: 'string', enum: NETROOT_ACTIONS } }, ['action']),
        readOnly: false,
        handler: (args) => m7Netroot(args.action as NetrootAction),
    },
    {
        name: 'm7_flash_boot',
        description:
            "Write a boot image to the M7's boot partition and nothing else, holding the m7 lease: the phone must be in fastboot and answer product m7_ul, the file must match sha256, and its cmdline must fit HBOOT's budget (160 bytes; past it HBOOT refuses to boot). dry_run checks only.",
        inputSchema: schema(
            {
                image: { type: 'string', description: 'absolute host path of boot.img' },
                sha256: { type: 'string' },
                dry_run: { type: 'boolean' },
            },
            ['image', 'sha256'],
        ),
        readOnly: false,
        destructive: true,
        handler: (args) => m7FlashBoot(String(args.image), String(args.sha256), args.dry_run === true),
    },
];
