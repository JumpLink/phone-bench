// The command line: what the user asked for.
//
// WHY THIS IS ITS OWN MODULE. The commands that write to a device need a
// gate: an exploit that runs code on the phone is never the default, and a
// run that was refused has to be told apart from a run that did something.
// The rule for that gate is a fact about the command line, so it lives
// here — where it can be tested without a device — and the commands ask
// it.
//
// THE EXIT CODES.
//
//   0  the run did what it was asked to do (a dry run included)
//   1  the run was read-only: the plan was printed, nothing was sent
//   2  the run was refused: a guard said no
//
// The code 2 is what tells a shell script that the run was refused rather
// than that it worked.

/** The exit codes the commands use. */
export const EXIT = {
    /** The run did what it was asked to do. */
    ok: 0,
    /** The run was read-only: nothing was sent to the device. */
    readOnly: 1,
    /** The run was refused by a guard. */
    refused: 2,
} as const;

/** The command the user asked for. */
export type Command =
    | 'apple-status'
    | 'apple-pwn'
    | 'apple-boot'
    | 'apple-fetch'
    | 'apple-kexec'
    | 'help'
    | 'version';

/** What the user asked for. */
export interface Options {
    /** The command. */
    readonly command: Command;
    /** Whether the exploit gate is open. */
    readonly exploit: boolean;
    /** Whether the run should only print the plan. */
    readonly dryRun: boolean;
    /** Which boot stage to run, for `apple-boot`. */
    readonly stage: 'limera1n' | 'ibss_dfu' | 'ibss' | 'payload';
    /** The kernel image, for `apple-kexec`. */
    readonly zimage?: string;
    /** The device tree, for `apple-kexec`. */
    readonly dtb?: string;
    /** The entry stub, for `apple-kexec`. */
    readonly stub?: string;
    /** Whether the output should be JSON. */
    readonly json: boolean;
}

/** The error a bad command line raises. */
export class UsageError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'UsageError';
    }
}

/** The boot stages the chain knows. */
export const STAGES = ['limera1n', 'ibss_dfu', 'ibss', 'payload'] as const;

/** The commands the CLI knows. */
export const COMMANDS: readonly Command[] = [
    'apple-status',
    'apple-pwn',
    'apple-boot',
    'apple-fetch',
    'apple-kexec',
];

/**
 * Reads the command line.
 *
 * The first argument that is not a flag is the command; the flags come
 * after it and may come in any order.
 */
export function parseOptions(argv: readonly string[]): Options {
    const flags = argv.filter((argument) => argument.startsWith('--'));
    const words = argv.filter((argument) => !argument.startsWith('--'));
    // A flag that takes a value swallows the word after it, so it must not
    // be taken for the command.
    const valued = new Set(['--stage', '--zimage', '--dtb', '--stub']);
    const commandWords: string[] = [];
    for (let index = 0; index < argv.length; index++) {
        const argument = argv[index] as string;
        if (argument.startsWith('--')) {
            if (valued.has(argument)) index++;
            continue;
        }
        commandWords.push(argument);
    }

    const command = (commandWords[0] ?? 'help') as Command;
    if (!COMMANDS.includes(command) && command !== 'help' && command !== 'version') {
        throw new UsageError(`unknown command: ${command}`);
    }

    const stage = flagValue(argv, '--stage') ?? 'limera1n';
    if (!STAGES.includes(stage as (typeof STAGES)[number])) {
        throw new UsageError(
            `unknown boot stage: ${stage} (it is ${STAGES.join(', ')})`,
        );
    }

    return {
        command,
        exploit: flags.includes('--exploit'),
        dryRun: flags.includes('--dry-run'),
        stage: stage as Options['stage'],
        zimage: flagValue(argv, '--zimage'),
        dtb: flagValue(argv, '--dtb'),
        stub: flagValue(argv, '--stub'),
        json: flags.includes('--json'),
    };
}

/**
 * The value of a flag that takes one.
 *
 * The value is the argument after the flag. A flag at the end of the
 * command line has no value, and that is a mistake worth naming.
 */
export function flagValue(argv: readonly string[], flag: string): string | undefined {
    const at = argv.indexOf(flag);
    if (at < 0) return undefined;
    const value = argv[at + 1];
    if (value === undefined || value.startsWith('--')) {
        throw new UsageError(`${flag} needs a value`);
    }
    return value;
}
