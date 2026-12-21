import { run } from '@gjsify/unit';

import testSuiteCli from './cli.spec.js';
import testSuiteCommand from './command.spec.js';
import testSuiteSwitchLink from './switch-link.spec.js';

run({
    testSuiteCli,
    testSuiteCommand,
    testSuiteSwitchLink,
});
