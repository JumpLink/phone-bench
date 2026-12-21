import { run } from '@gjsify/unit';

import testSuiteAppleDfu from './apple-dfu.spec.js';
import testSuiteBootChain from './boot-chain.spec.js';
import testSuiteLinux from './linux.spec.js';
import testSuiteM7 from './m7.spec.js';
import testSuiteOibConsole from './oib-console.spec.js';
import testSuiteSphaira from './sphaira.spec.js';
import testSuiteSwitchLink from './switch-link.spec.js';
import testSuiteXiaomi from './xiaomi.spec.js';

run({
    testSuiteAppleDfu,
    testSuiteBootChain,
    testSuiteLinux,
    testSuiteM7,
    testSuiteOibConsole,
    testSuiteSphaira,
    testSuiteSwitchLink,
    testSuiteXiaomi,
});
