import { _ } from '@phone-bench/core';

import { command } from '../command.js';
import { McpServer, serveStdio } from '../mcp/server.js';
import { TOOLS } from '../mcp/tools/index.js';

export const mcpCommands = [
    command({
        name: 'mcp',
        describe: _('serve the bench as an MCP server on stdio'),
        options: {
            'allow-write': {
                type: 'boolean',
                default: false,
                describe: _('also offer the tools that change a device or an account'),
            },
        },
        run: ({ allowWrite }) => serveStdio(new McpServer(TOOLS, allowWrite)),
    }),
];
