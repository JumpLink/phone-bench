import { run } from '@gjsify/unit';

import testSuiteFoundation from './foundation.spec.js';
import testSuiteHost from './host.spec.js';
import testSuiteSwitchRemote from './switch-remote.spec.js';
import testSuiteSwitchUsb from './switch-usb.spec.js';
import testSuiteXiaomi from './xiaomi.spec.js';
import testSuiteXiaomiBind from './xiaomi-bind.spec.js';

run({
    testSuiteFoundation,
    testSuiteHost,
    testSuiteSwitchRemote,
    testSuiteSwitchUsb,
    testSuiteXiaomi,
    testSuiteXiaomiBind,
});
