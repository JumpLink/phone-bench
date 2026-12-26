import { run } from '@gjsify/unit';

import testSuiteFeedback from './feedback.spec.js';
import testSuiteInstallRun from './install-run.spec.js';
import testSuitePhoneView from './phone-view.spec.js';
import testSuitePhoneWatcher from './phone-watcher.spec.js';
import testSuitePriel from './priel.spec.js';
import testSuiteRequest from './request.spec.js';
import testSuiteSharedView from './shared-view.spec.js';

run({
    testSuiteFeedback,
    testSuiteInstallRun,
    testSuitePhoneView,
    testSuitePhoneWatcher,
    testSuitePriel,
    testSuiteRequest,
    testSuiteSharedView,
});
