// Every MCP tool, one file per domain.

import type { Tool } from '../tool.js';
import { appleTools } from './apple.js';
import { cameraTools } from './camera.js';
import { linuxTools } from './linux.js';
import { m7Tools } from './m7.js';
import { sdTools } from './sd.js';
import { switchTools } from './switch.js';
import { switchLinkTools } from './switch-link.js';
import { systemTools } from './systems.js';
import { xiaomiTools } from './xiaomi.js';

export const TOOLS: readonly Tool[] = [
    ...switchTools,
    ...sdTools,
    ...switchLinkTools,
    ...appleTools,
    ...cameraTools,
    ...m7Tools,
    ...linuxTools,
    ...systemTools,
    ...xiaomiTools,
];
