// The MCP server over stdio: JSON-RPC 2.0, one message per line.
//
// WHY BY HAND. The bench needs four methods. The tools declare plain JSON
// schemas, which is what the protocol sends anyway.
//
// STDOUT IS THE PROTOCOL. Nothing else may print there while it serves, so
// `console.log` is sent to stderr.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GioUnix from 'gi://GioUnix';

import { VERSION } from '../version.js';
import type { Tool } from './tool.js';

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

type Id = string | number | null;
interface Message {
    readonly id?: Id;
    readonly method?: string;
    readonly params?: Record<string, unknown>;
}

function failure(id: Id, code: number, message: string) {
    return { jsonrpc: '2.0', id, error: { code, message } };
}

/** Checks the arguments against the parts of JSON schema the tools use. */
function argumentProblem(tool: Tool, args: Record<string, unknown>): string | undefined {
    const properties = tool.inputSchema.properties as Record<string, { type?: string; enum?: unknown[] }>;
    for (const name of tool.inputSchema.required as string[]) {
        if (args[name] === undefined) return `${name} is required`;
    }
    for (const [name, value] of Object.entries(args)) {
        const wanted = properties[name];
        if (wanted === undefined) return `unknown argument ${name}`;
        if (value === null || value === undefined) continue;
        const actual = Array.isArray(value) ? 'array' : typeof value;
        const type = wanted.type === 'integer' ? 'number' : wanted.type;
        if (type !== undefined && type !== actual) return `${name} must be of type ${wanted.type}`;
        if (wanted.type === 'integer' && !Number.isInteger(value)) return `${name} must be an integer`;
        if (wanted.enum !== undefined && !wanted.enum.includes(value)) {
            return `${name} must be one of ${wanted.enum.join(', ')}`;
        }
    }
    return undefined;
}

export class McpServer {
    readonly tools: readonly Tool[];

    constructor(tools: readonly Tool[], allowWrite: boolean) {
        this.tools = tools.filter((tool) => tool.readOnly || allowWrite);
    }

    private async call(params: Record<string, unknown>) {
        const tool = this.tools.find((candidate) => candidate.name === params.name);
        if (tool === undefined) return undefined;
        const answer = (text: string, isError = false) => ({
            content: [{ type: 'text', text }],
            ...(isError ? { isError: true } : {}),
        });
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        const problem = argumentProblem(tool, args);
        if (problem !== undefined) return answer(`UsageError: ${problem}`, true);
        try {
            return answer(JSON.stringify(await tool.handler(args)));
        } catch (error) {
            const known = error instanceof Error;
            return answer(known ? `${error.name}: ${error.message}` : String(error), true);
        }
    }

    /** Answers one message; a notification has no answer. */
    async handle(message: Message): Promise<object | undefined> {
        const { id, method, params = {} } = message;
        if (id === undefined) return undefined;
        const answer = (result: object) => ({ jsonrpc: '2.0', id, result });
        switch (method) {
            case 'initialize': {
                const asked = String(params.protocolVersion);
                return answer({
                    protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
                    capabilities: { tools: {} },
                    serverInfo: { name: 'phone-bench', version: VERSION },
                });
            }
            case 'ping':
                return answer({});
            case 'tools/list':
                return answer({
                    tools: this.tools.map((tool) => ({
                        name: tool.name,
                        description: tool.description,
                        inputSchema: tool.inputSchema,
                        annotations: {
                            readOnlyHint: tool.readOnly,
                            destructiveHint: tool.destructive === true,
                        },
                    })),
                });
            case 'tools/call': {
                const result = await this.call(params);
                return result === undefined
                    ? failure(id, -32602, `unknown tool ${String(params.name)}`)
                    : answer(result);
            }
            default:
                return failure(id, -32601, `method not found: ${String(method)}`);
        }
    }

    /** Answers one line of input. */
    async handleLine(line: string): Promise<object | undefined> {
        let message: unknown;
        try {
            message = JSON.parse(line);
        } catch (error) {
            return failure(null, -32700, `parse error: ${String(error)}`);
        }
        if (message === null || typeof message !== 'object' || Array.isArray(message)) {
            return failure(null, -32600, 'invalid request');
        }
        return this.handle(message as Message);
    }
}

/** Serves until stdin closes. One message is answered before the next is read. */
export async function serveStdio(server: McpServer): Promise<number> {
    console.log = (...parts: unknown[]) => console.error(...parts);
    const input = new Gio.DataInputStream({ base_stream: new GioUnix.InputStream({ fd: 0 }) });
    const output = new GioUnix.OutputStream({ fd: 1 });
    for (;;) {
        const line = await new Promise<string | null>((resolve, reject) => {
            input.read_line_async(GLib.PRIORITY_DEFAULT, null, (_source, result) => {
                try {
                    resolve(input.read_line_finish_utf8(result)[0]);
                } catch (error) {
                    reject(error);
                }
            });
        });
        if (line === null) return 0;
        if (line.trim() === '') continue;
        const answer = await server.handleLine(line);
        if (answer !== undefined)
            output.write_all(new TextEncoder().encode(`${JSON.stringify(answer)}\n`), null);
    }
}
