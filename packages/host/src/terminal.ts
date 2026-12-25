// Asking a person something, at a terminal.
//
// WHY SYNCHRONOUS. The Python prototype reads a line with `input()` in the
// middle of its flow, and the flows keep that shape: a question is asked
// where its answer is needed. Reading fd 0 byte by byte is the only way
// GJS offers that without a main loop; node:fs's readSync knows the
// standard descriptors.
//
// THE PASSWORD IS NOT ECHOED. `stty -echo` around the read is what
// `getpass` does; if stty is missing the read still happens, and the
// caller's message says that the input is visible.

import { readSync, writeSync } from 'node:fs';
import process from 'node:process';

import { runProgram } from './program.js';

/** Whether both stdin and stderr are a terminal, so a question can be asked and seen. */
export function isInteractive(): boolean {
    return process.stdin.isTTY === true && process.stderr.isTTY === true;
}

/** Writes a prompt to stderr (stdout stays the report) and reads one line from stdin. */
export function readLine(promptText: string): string {
    return readAnswer(promptText) ?? '';
}

/** Like `readLine`, but undefined when nobody can answer any more: Ctrl+D, or the terminal is gone. */
export function readAnswer(promptText: string): string | undefined {
    writeSync(2, promptText);
    return readLineFromStdin();
}

/** Reads one line without echoing it, for a password. */
export function readSecret(promptText: string): string {
    writeSync(2, promptText);
    const echoOff = runProgram(['stty', '-echo']).ok;
    try {
        return readLineFromStdin() ?? '';
    } finally {
        if (echoOff) runProgram(['stty', 'echo']);
        writeSync(2, '\n');
    }
}

function readLineFromStdin(): string | undefined {
    const bytes: number[] = [];
    const buffer = new Uint8Array(1);
    for (;;) {
        let read: number;
        try {
            read = readSync(0, buffer, 0, 1, null);
        } catch {
            read = 0;
        }
        if (read === 0) {
            if (bytes.length === 0) return undefined;
            break;
        }
        const byte = buffer[0] as number;
        if (byte === 0x0a) break;
        if (byte !== 0x0d) bytes.push(byte);
    }
    return new TextDecoder().decode(Uint8Array.from(bytes));
}
