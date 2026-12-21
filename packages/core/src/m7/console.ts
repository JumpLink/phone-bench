// The shell on the M7's USB console: how a command is framed, and the lines
// that restart the phone.

/** One line for the console and the seconds to wait after it. */
export type ConsoleLine = readonly [line: string, pauseSeconds: number];

/** Interrupts whatever the shell is doing. */
export const INTERRUPT = '\x03';

// `sync; echo c` never reached the crash while the network root hung: sync
// blocked on NFS and the restart reported "did not go down". sync now runs in
// the background, and the crash line uses only shell builtins, so it needs
// nothing from the root.
const CRASH_LINES: readonly ConsoleLine[] = [
    ['sync &\n', 2],
    ['echo c > /proc/sysrq-trigger\n', 0.5],
];

// HTC's reboot reason lives in IMEM. A panic restart skips the reboot
// notifiers, so the bootloader magic written before the crash survives and
// HBOOT starts straight into fastboot; HBOOT resets it to normal itself.
const BOOTLOADER_LINE: ConsoleLine = ['busybox devmem 0x2A03FF00 32 0x77665500\n', 0.5];

/**
 * The console lines that crash the phone.
 *
 * WHY A CRASH. A clean warm reset from Linux never boots Linux again (QDL or
 * HBOOT), but the kernel's restart after a panic does (panic=5 on the command
 * line). It also leaves the boot in the pstore.
 */
export function crashLines(how: 'crash' | 'bootloader'): readonly ConsoleLine[] {
    return how === 'bootloader' ? [BOOTLOADER_LINE, ...CRASH_LINES] : CRASH_LINES;
}

/**
 * Frames a command so its output can be cut out of the console stream.
 *
 * The quotes keep the markers out of the shell's echo of this line: only the
 * output of the echo commands carries them unbroken. One line, because bash
 * echoes a second one after the first one's output.
 */
export function wrapCommand(command: string, nonce: string): string {
    return `echo M7B_"${nonce}"; ${command}; echo M7E_"${nonce}" rc=$?\n`;
}

// Bash's bracketed paste and the cursor query of busybox ash.
// oxlint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

// The line break is part of the marker: without it the last digits of the exit code may still be on
// their way. The marker need not start a line: `printf x` leaves the cursor behind its output.
const endMarker = (nonce: string): RegExp => new RegExp(`M7E_${nonce} rc=(\\d+)\\r*\\n`);

/** Whether the end marker is in this part of the console stream. */
export function hasEnded(raw: Uint8Array, nonce: string): boolean {
    return endMarker(nonce).test(new TextDecoder().decode(raw));
}

/** What a framed command printed; `rc` is null while it has not ended. */
export interface CommandOutput {
    readonly output: string;
    readonly rc: number | null;
}

/** Cuts the output of the command framed with `nonce` out of the console stream. */
export function extractOutput(raw: Uint8Array, nonce: string): CommandOutput {
    const text = new TextDecoder().decode(raw).replace(ANSI, '').replaceAll('\r', '');
    const begin = `M7B_${nonce}\n`;
    const start = text.indexOf(begin);
    if (start < 0) return { output: '', rc: null };
    const body = text.slice(start + begin.length);
    const end = endMarker(nonce).exec(body);
    if (end === null) return { output: body, rc: null };
    return { output: body.slice(0, end.index), rc: Number(end[1]) };
}
