import { run } from '@gjsify/unit';

import testSuiteAppleDfu from './apple-dfu.spec.js';
import testSuiteBootChain from './boot-chain.spec.js';
import testSuiteOibConsole from './oib-console.spec.js';

run({
    testSuiteAppleDfu,
    testSuiteBootChain,
    testSuiteOibConsole,
});
