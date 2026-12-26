import { configure, run } from '@gjsify/unit';

import testSuiteAppleDevices from './apple-devices.spec.js';
import testSuiteAppleFetch from './apple-fetch.spec.js';
import testSuiteAppleLinux from './apple-linux.spec.js';
import testSuiteAppleOib from './apple-oib.spec.js';
import testSuiteApplePwn from './apple-pwn.spec.js';
import testSuiteCamera from './camera.spec.js';
import testSuiteFoundation from './foundation.spec.js';
import testSuiteSwitchBootQueue from './switch-boot-queue.spec.js';
import testSuiteSwitchInventory from './switch-inventory.spec.js';
import testSuiteSwitchRcm from './switch-rcm.spec.js';
import testSuiteSwitchSd from './switch-sd.spec.js';
import testSuiteSwitchRoot from './switch-root.spec.js';
import testSuiteHost from './host.spec.js';
import testSuiteLinux from './linux.spec.js';
import testSuiteM7 from './m7.spec.js';
import testSuitePartitionTable from './partition-table.spec.js';
import testSuiteSwitchRemote from './switch-remote.spec.js';
import testSuiteSwitchUsb from './switch-usb.spec.js';
import testSuiteSystems from './systems.spec.js';
import testSuiteXiaomi from './xiaomi.spec.js';
import testSuiteXiaomiBind from './xiaomi-bind.spec.js';

// The usual two minutes are short for all of them on a busy computer.
configure({ runTimeout: 300_000 });

run({
    testSuiteAppleDevices,
    testSuiteAppleFetch,
    testSuiteAppleLinux,
    testSuiteAppleOib,
    testSuiteApplePwn,
    testSuiteCamera,
    testSuiteFoundation,
    testSuiteSwitchBootQueue,
    testSuiteSwitchInventory,
    testSuiteSwitchRcm,
    testSuiteSwitchSd,
    testSuiteSwitchRoot,
    testSuiteHost,
    testSuiteLinux,
    testSuiteM7,
    testSuitePartitionTable,
    testSuiteSwitchRemote,
    testSuiteSwitchUsb,
    testSuiteSystems,
    testSuiteXiaomi,
    testSuiteXiaomiBind,
});
