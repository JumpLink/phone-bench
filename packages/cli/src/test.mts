import { run } from '@gjsify/unit';

import testSuiteCli from './cli.spec.js';
import testSuiteCommand from './command.spec.js';

run({
    testSuiteCli,
    testSuiteCommand,
});
