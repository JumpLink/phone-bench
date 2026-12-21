import { run } from '@gjsify/unit';

import testSuiteFoundation from './foundation.spec.js';
import testSuiteHost from './host.spec.js';
import testSuiteXiaomi from './xiaomi.spec.js';
import testSuiteXiaomiBind from './xiaomi-bind.spec.js';

run({
    testSuiteFoundation,
    testSuiteHost,
    testSuiteXiaomi,
    testSuiteXiaomiBind,
});
