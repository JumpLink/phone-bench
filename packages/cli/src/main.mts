// phone-bench: the command line.

import './i18n-init.js';

import GLib from 'gi://GLib';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';

import { _, UsageError } from '@phone-bench/core';

import { reportError } from './command.js';
import { COMMANDS } from './commands/index.js';
import { uiLanguage } from './i18n.js';
import { VERSION } from './version.js';

async function main(): Promise<number> {
    const parser = yargs(hideBin(process.argv))
        .scriptName('phone-bench')
        .command([...COMMANDS])
        .demandCommand(1, _('Give a command; `phone-bench --help` lists them.'))
        .strict()
        .locale(uiLanguage())
        .version(VERSION)
        .help()
        .exitProcess(false)
        .fail((message, error) => {
            throw error ?? new UsageError(message);
        });
    await parser.parseAsync();
    // The commands exit themselves; only --help and --version come back here.
    return 0;
}

// GJS runs no event loop of its own: this one lives until `process.exit`.
const loop = new GLib.MainLoop(null, false);
main()
    .catch(reportError)
    .then((code) => process.exit(code));
loop.run();
