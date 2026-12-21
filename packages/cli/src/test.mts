import { run } from '@gjsify/unit';

import testSuiteAppleTools from './apple-tools.spec.js';
import testSuiteCommand from './command.spec.js';
import testSuiteSwitchLink from './switch-link.spec.js';

run({
    testSuiteAppleTools,
    testSuiteCommand,
    testSuiteSwitchLink,
});
