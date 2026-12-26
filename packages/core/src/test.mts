import { run } from '@gjsify/unit';

import testSuiteAppleDevices from './apple-devices.spec.js';
import testSuiteAppleDfu from './apple-dfu.spec.js';
import testSuiteAppleLinux from './apple-linux.spec.js';
import testSuiteApplePwn from './apple-pwn.spec.js';
import testSuiteBootChain from './boot-chain.spec.js';
import testSuiteGuide from './guide.spec.js';
import testSuiteLinux from './linux.spec.js';
import testSuiteM7 from './m7.spec.js';
import testSuiteOibConsole from './oib-console.spec.js';
import testSuiteOpenRecovery from './open-recovery.spec.js';
import testSuitePorting from './porting.spec.js';
import testSuiteBootImage from './boot-image.spec.js';
import testSuiteBootForRecovery from './boot-for-recovery.spec.js';
import testSuiteBootloaderLog from './bootloader-log.spec.js';
import testSuiteBootTry from './boot-try.spec.js';
import testSuitePortingLinux from './porting-linux.spec.js';
import testSuitePortingFiles from './porting-files.spec.js';
import testSuiteSharedFolders from './shared-folders.spec.js';
import testSuitePartitionTable from './partition-table.spec.js';
import testSuiteSphaira from './sphaira.spec.js';
import testSuiteSwitch from './switch.spec.js';
import testSuiteSwitchDiagnosis from './switch-diagnosis.spec.js';
import testSuiteSwitchLink from './switch-link.spec.js';
import testSuiteSystems from './systems.spec.js';
import testSuiteSystemsProviders from './systems-providers.spec.js';
import testSuiteUpdateScript from './update-script.spec.js';
import testSuiteWebcam from './webcam.spec.js';
import testSuiteXiaomi from './xiaomi.spec.js';

run({
    testSuiteAppleDevices,
    testSuiteAppleDfu,
    testSuiteAppleLinux,
    testSuiteApplePwn,
    testSuiteBootChain,
    testSuiteGuide,
    testSuiteLinux,
    testSuiteM7,
    testSuiteOibConsole,
    testSuiteOpenRecovery,
    testSuitePorting,
    testSuiteBootImage,
    testSuiteBootForRecovery,
    testSuiteBootloaderLog,
    testSuiteBootTry,
    testSuitePortingLinux,
    testSuitePortingFiles,
    testSuiteSharedFolders,
    testSuitePartitionTable,
    testSuiteSphaira,
    testSuiteSwitch,
    testSuiteSwitchDiagnosis,
    testSuiteSwitchLink,
    testSuiteSystems,
    testSuiteSystemsProviders,
    testSuiteUpdateScript,
    testSuiteWebcam,
    testSuiteXiaomi,
});
