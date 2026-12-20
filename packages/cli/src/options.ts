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
    | 'xiaomi'
    | 'apple-status'
    | 'apple-pwn'
    | 'apple-boot'
    | 'apple-fetch'
    | 'apple-kexec'
    | 'help'
    | 'version';

/** The subcommands of `xiaomi`. */
export type XiaomiCommand = 'status' | 'unlock-check' | 'unlock' | 'login' | 'bind-phone' | 'logout';

/** The subcommands the CLI knows. */
export const XIAOMI_COMMANDS: readonly XiaomiCommand[] = [
    'status',
    'unlock-check',
    'unlock',
    'login',
    'bind-phone',
    'logout',
];

/** What a `xiaomi` run takes. */
export interface XiaomiOptions {
    /** The subcommand. */
    readonly command: XiaomiCommand;
    /** The fastboot serial, when there is more than one device. */
    readonly serial?: string;
    /** The fastboot product (default `apollo`). */
    readonly product?: string;
    /** The unlock server zone. */
    readonly zone?: string;
    /** Whether the caller accepts that a finished wait spends the month's token. */
    readonly yes: boolean;
    /** Whether a login writes the session file. */
    readonly saveSession: boolean;
    /** Whether `unlock` may erase the phone (it still asks for the phrase). */
    readonly eraseAllData: boolean;
    /** The code channel for a login. */
    readonly channel?: 'sms' | 'email';
    /** The SMS/e-mail code handed in. */
    readonly code?: string;
    /** A second code, from the recovery e-mail of an identity check. */
    readonly emailCode?: string;
    /** The CAPTCHA text a person read. */
    readonly captcha?: string;
    /** The phone number to bind. */
    readonly phone?: string;
    /** The slider token, only from the app's captcha SDK. */
    readonly vtoken?: string;
    /** Whether binding replaces the number already on the account. */
    readonly replace: boolean;
    /** Whether a login should have a code sent. */
    readonly sendCode: boolean;
}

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
    /** The Xiaomi run, when the command is `xiaomi`. */
    readonly xiaomi?: XiaomiOptions;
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
    'xiaomi',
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
    const valued = new Set([
        '--stage',
        '--zimage',
        '--dtb',
        '--stub',
        '--serial',
        '--product',
        '--zone',
        '--channel',
        '--code',
        '--email-code',
        '--captcha',
        '--phone',
        '--vtoken',
    ]);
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

    const xiaomi =
        command === 'xiaomi' ? parseXiaomi(argv, commandWords[1]) : undefined;

    return {
        command,
        exploit: flags.includes('--exploit'),
        dryRun: flags.includes('--dry-run'),
        stage: stage as Options['stage'],
        zimage: flagValue(argv, '--zimage'),
        dtb: flagValue(argv, '--dtb'),
        stub: flagValue(argv, '--stub'),
        json: flags.includes('--json'),
        xiaomi,
    };
}

/** Reads the `xiaomi` subcommand and its flags. */
function parseXiaomi(argv: readonly string[], word: string | undefined): XiaomiOptions {
    const command = (word ?? 'status') as XiaomiCommand;
    if (!XIAOMI_COMMANDS.includes(command)) {
        throw new UsageError(`unknown xiaomi command: ${command} (it is ${XIAOMI_COMMANDS.join(', ')})`);
    }
    const flags = argv.filter((argument) => argument.startsWith('--'));
    const channel = flagValue(argv, '--channel');
    if (channel !== undefined && channel !== 'sms' && channel !== 'email') {
        throw new UsageError(`unknown channel: ${channel} (it is sms or email)`);
    }
    return {
        command,
        serial: flagValue(argv, '--serial'),
        product: flagValue(argv, '--product'),
        zone: flagValue(argv, '--zone'),
        yes: flags.includes('--yes'),
        saveSession: flags.includes('--save-session'),
        eraseAllData: flags.includes('--erase-all-data'),
        channel: channel as XiaomiOptions['channel'],
        code: flagValue(argv, '--code'),
        emailCode: flagValue(argv, '--email-code'),
        captcha: flagValue(argv, '--captcha'),
        phone: flagValue(argv, '--phone'),
        vtoken: flagValue(argv, '--vtoken'),
        replace: flags.includes('--replace'),
        sendCode: flags.includes('--send-code'),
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
