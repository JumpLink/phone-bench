// `dev/test.mjs` runs the parts side by side, each in a process of its own. Without
// PHONE_BENCH_TEST_PART this runs all suites one after the other.

import GLib from 'gi://GLib';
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
import { testSuiteOpenedRecoveries, testSuiteSharedPartition, testSuiteSystems } from './systems.spec.js';
import testSuiteTestParts, { suitesOfPart } from './test-parts.spec.js';
import testSuiteXiaomi from './xiaomi.spec.js';
import testSuiteXiaomiBind from './xiaomi-bind.spec.js';

const SUITES = {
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
    testSuiteXiaomi,
    testSuiteXiaomiBind,
    testSuiteOpenedRecoveries,
    testSuiteSharedPartition,
    testSuiteSystems,
    testSuiteTestParts,
};

/** Each suite stands in exactly one part. The parts take about the same time. */
const PARTS: readonly (readonly string[])[] = [
    ['testSuiteSharedPartition'],
    ['testSuiteOpenedRecoveries'],
    [
        'testSuiteSystems',
        'testSuiteAppleDevices',
        'testSuiteAppleFetch',
        'testSuiteAppleLinux',
        'testSuiteAppleOib',
        'testSuiteApplePwn',
        'testSuiteCamera',
        'testSuiteFoundation',
        'testSuiteSwitchBootQueue',
        'testSuiteSwitchInventory',
        'testSuiteSwitchRcm',
        'testSuiteSwitchSd',
        'testSuiteSwitchRoot',
        'testSuiteHost',
        'testSuiteLinux',
        'testSuiteM7',
        'testSuitePartitionTable',
        'testSuiteSwitchRemote',
        'testSuiteSwitchUsb',
        'testSuiteXiaomi',
        'testSuiteXiaomiBind',
        'testSuiteTestParts',
    ],
];

// The usual two minutes are short on a busy computer.
configure({ runTimeout: 300_000 });

run(suitesOfPart(SUITES, PARTS, GLib.getenv('PHONE_BENCH_TEST_PART')));
