// The commands that talk to a running Switch.

import type { CommandModule } from 'yargs';

import { CONSOLE_KEY_PATH, _, fmt } from '@phone-bench/core';
import { createBenchKey } from '@phone-bench/host';

import { command, emit, jsonOption } from '../command.js';

export const switchLinkCommands: readonly CommandModule[] = [
    command({
        name: 'switch-bench-key',
        describe: _("create the host key for Sphaira's bench channel if it is missing"),
        options: {
            force: { type: 'boolean', default: false, describe: _('replace an existing key') },
            json: jsonOption(),
        },
        run: ({ force, json }) => {
            const { path, created } = createBenchKey(force);
            emit({ path, created, console_path: CONSOLE_KEY_PATH }, json, () =>
                [
                    created
                        ? fmt(_('Created the bench key {path}'), { path })
                        : fmt(_('The bench key {path} exists; it was not changed (--force replaces it)'), {
                              path,
                          }),
                    fmt(
                        _(
                            'Copy it to the SD card as {path} (over MTP or UMS); this command does not write the card.',
                        ),
                        { path: CONSOLE_KEY_PATH },
                    ),
                ].join('\n'),
            );
        },
    }),
];
