// How a command is declared and run.
//
// A command returns its exit code. An expected failure is a `BenchError`: its
// message goes to stderr without a trace and its `exitCode` ends the run.

import type {
    ArgumentsCamelCase,
    CommandModule,
    InferredOptionTypes,
    Options,
    PositionalOptions,
} from 'yargs';

import { _, BenchError, fmt } from '@phone-bench/core';

import { EXIT } from './exit.js';

/** Ends the process. On GJS this also ends the main loop. */
export function exit(code: number): never {
    process.exit(code);
}

/** Prints a failure and returns the exit code it asks for. */
export function reportError(error: unknown): number {
    if (error instanceof BenchError) {
        console.error(fmt(_('phone-bench: {error}'), { error: error.message }));
        return error.exitCode;
    }
    console.error(error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error));
    return EXIT.readOnly;
}

/** Declares a command whose `run` returns the exit code (nothing means 0). */
export function command<
    const O extends Readonly<Record<string, Options>> = {},
    const P extends Readonly<Record<string, PositionalOptions>> = {},
>(definition: {
    /** The name, with its positionals: `job <directory>`. */
    readonly name: string;
    /** `false` hides the command from the help. */
    readonly describe: string | false;
    readonly positionals?: P;
    readonly options?: O;
    readonly run: (
        args: ArgumentsCamelCase<InferredOptionTypes<O> & InferredOptionTypes<P>>,
    ) => Promise<number | void> | number | void;
}): CommandModule {
    return {
        command: definition.name,
        describe: definition.describe,
        builder: (yargs) => {
            for (const [name, positional] of Object.entries(definition.positionals ?? {})) {
                yargs.positional(name, positional);
            }
            return yargs.options(definition.options ?? {});
        },
        handler: async (args) => {
            let code: number;
            try {
                code = (await definition.run(args as never)) ?? EXIT.ok;
            } catch (error) {
                code = reportError(error);
            }
            exit(code);
        },
    };
}

/** Prints a record: as JSON with `--json`, else as the text a person reads. */
export function emit<T>(record: T, json: boolean | undefined, text: (record: T) => string): void {
    console.log(json === true ? JSON.stringify(record, null, 2) : text(record));
}

/** The `--json` flag most commands have. */
export const jsonOption = () => ({ type: 'boolean', default: false, describe: _('print JSON') }) as const;
