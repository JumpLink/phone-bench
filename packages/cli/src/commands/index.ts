// Every command of the CLI, one file per domain.

import type { CommandModule } from 'yargs';

import { appleCommands } from './apple.js';
import { cameraCommands } from './camera.js';
import { jobCommands } from './job.js';
import { linuxCommands } from './linux.js';
import { mcpCommands } from './mcp.js';
import { switchCommands } from './switch.js';
import { switchLinkCommands } from './switch-link.js';
import { systemCommands } from './systems.js';
import { xiaomiCommands } from './xiaomi.js';

export const COMMANDS: readonly CommandModule[] = [
    ...switchCommands,
    ...switchLinkCommands,
    ...appleCommands,
    ...cameraCommands,
    ...linuxCommands,
    ...systemCommands,
    ...xiaomiCommands,
    ...jobCommands,
    ...mcpCommands,
];
