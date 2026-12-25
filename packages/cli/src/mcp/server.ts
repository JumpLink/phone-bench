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

import { UsageError, questionText } from '@phone-bench/core';

import { VERSION } from '../version.js';
import type { AskPerson, Tool } from './tool.js';

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

type Id = string | number | null;
interface Message {
    readonly id?: Id;
    readonly method?: string;
    readonly params?: Record<string, unknown>;
    /** In an answer to a question of ours. */
    readonly result?: Record<string, unknown>;
    readonly error?: { readonly message?: string };
}

/** Sends one request to the client and waits for its answer; undefined when it gives none. */
export type AskClient = (method: string, params: object, during: Id) => Promise<Message | undefined>;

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
    /** How the server reaches the client; without it no tool can ask. */
    askClient: AskClient | undefined;
    private clientShowsQuestions = false;

    constructor(tools: readonly Tool[], allowWrite: boolean) {
        this.tools = tools.filter((tool) => tool.readOnly || allowWrite);
    }

    /** The question goes to the person through the client (`elicitation/create`), not to the agent. */
    private person(during: Id): AskPerson | undefined {
        const { askClient } = this;
        if (askClient === undefined || !this.clientShowsQuestions) return undefined;
        return async (question) => {
            const reply = await askClient(
                'elicitation/create',
                {
                    message: questionText(question),
                    requestedSchema: { type: 'object', properties: {}, required: [] },
                },
                during,
            );
            const action = reply?.result?.action;
            if (action === 'accept') return true;
            if (action === 'decline') return false;
            const why = reply?.error?.message;
            throw new UsageError(
                `the person did not answer${why === undefined ? '' : ` (${why})`}; nothing was changed`,
            );
        };
    }

    private async call(params: Record<string, unknown>, id: Id) {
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
            return answer(JSON.stringify(await tool.handler(args, this.person(id))));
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
                const can = params.capabilities as { elicitation?: unknown } | undefined;
                this.clientShowsQuestions = can?.elicitation !== undefined;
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
                const result = await this.call(params, id);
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

/** Where the lines come from and go to; undefined is the end. */
export interface Lines {
    read(): Promise<string | undefined>;
    write(line: string): void;
}

const parsed = (line: string): Message => {
    try {
        const message: unknown = JSON.parse(line);
        return message !== null && typeof message === 'object' ? (message as Message) : {};
    } catch {
        return {};
    }
};

/**
 * Answers one message before it takes the next. While a tool waits for the
 * person, the lines go on: a ping is answered, a cancel of that call ends the
 * question, and everything else has to wait.
 */
export async function serveLines(server: McpServer, lines: Lines): Promise<void> {
    const waiting: string[] = [];
    let ended = false;
    let count = 0;
    const read = async (): Promise<string | undefined> => {
        const line = ended ? undefined : await lines.read();
        ended = line === undefined;
        return line;
    };
    const reply = async (line: string): Promise<void> => {
        const answer = await server.handleLine(line);
        if (answer !== undefined) lines.write(JSON.stringify(answer));
    };
    server.askClient = async (method, params, during) => {
        count += 1;
        const id = `phone-bench-${count}`;
        lines.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
        for (;;) {
            const line = await read();
            if (line === undefined) return undefined;
            const message = parsed(line);
            if (message.id === id && message.method === undefined) return message;
            if (message.method === 'ping') await reply(line);
            else if (message.method === 'notifications/cancelled' && message.params?.requestId === during) {
                return undefined;
            } else waiting.push(line);
        }
    };
    for (;;) {
        const line = waiting.shift() ?? (await read());
        if (line === undefined) return;
        if (line.trim() !== '') await reply(line);
    }
}

/** Serves until stdin closes. */
export async function serveStdio(server: McpServer): Promise<number> {
    console.log = (...parts: unknown[]) => console.error(...parts);
    const input = new Gio.DataInputStream({ base_stream: new GioUnix.InputStream({ fd: 0 }) });
    const output = new GioUnix.OutputStream({ fd: 1 });
    await serveLines(server, {
        read: () =>
            new Promise((resolve, reject) => {
                input.read_line_async(GLib.PRIORITY_DEFAULT, null, (_source, result) => {
                    try {
                        resolve(input.read_line_finish_utf8(result)[0] ?? undefined);
                    } catch (error) {
                        reject(error);
                    }
                });
            }),
        write: (line) => void output.write_all(new TextEncoder().encode(`${line}\n`), null),
    });
    return 0;
}
