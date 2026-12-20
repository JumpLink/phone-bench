import { run } from '@gjsify/unit';

import testSuiteHost from './host.spec.js';
import testSuiteXiaomi from './xiaomi.spec.js';

run({
    testSuiteHost,
    testSuiteXiaomi,
});
