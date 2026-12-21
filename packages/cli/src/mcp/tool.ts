// What an MCP tool is, and the helpers to declare its input.

/** A JSON schema, as far as the tools use one. */
export type Schema = Readonly<Record<string, unknown>>;

export interface Tool {
    readonly name: string;
    /** For an agent: English, never translated. */
    readonly description: string;
    readonly inputSchema: Schema;
    /** A tool that is not read-only is listed only with `--allow-write`. */
    readonly readOnly: boolean;
    readonly destructive?: boolean;
    readonly handler: (args: Record<string, unknown>) => Promise<unknown> | unknown;
}

/** An object schema. */
export function schema(properties: Record<string, Schema> = {}, required: readonly string[] = []): Schema {
    return { type: 'object', properties, required, additionalProperties: false };
}

/** An optional text argument; an empty one counts as missing. */
export const optionalText = (value: unknown): string | undefined =>
    value === undefined || value === null || value === '' ? undefined : String(value);
