import { run } from '@gjsify/unit';

import testSuiteAppleDfu from './apple-dfu.spec.js';
import testSuiteBootChain from './boot-chain.spec.js';
import testSuiteGuide from './guide.spec.js';
import testSuiteOibConsole from './oib-console.spec.js';
import testSuiteXiaomi from './xiaomi.spec.js';

run({
    testSuiteAppleDfu,
    testSuiteBootChain,
    testSuiteGuide,
    testSuiteOibConsole,
    testSuiteXiaomi,
});
