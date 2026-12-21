import { run } from '@gjsify/unit';

import testSuiteHost from './host.spec.js';
import testSuiteXiaomi from './xiaomi.spec.js';
import testSuiteXiaomiBind from './xiaomi-bind.spec.js';

run({
    testSuiteHost,
    testSuiteXiaomi,
    testSuiteXiaomiBind,
});
