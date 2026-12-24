import { run } from '@gjsify/unit';

import testSuiteAppleTools from './apple-tools.spec.js';
import testSuiteCommand from './command.spec.js';
import testSuiteSwitch from './switch.spec.js';
import testSuiteSwitchLink from './switch-link.spec.js';
import testSuiteSystems from './systems.spec.js';

run({
    testSuiteAppleTools,
    testSuiteCommand,
    testSuiteSwitch,
    testSuiteSwitchLink,
    testSuiteSystems,
});
