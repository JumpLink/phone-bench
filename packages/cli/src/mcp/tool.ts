// What an MCP tool is, and the helpers to declare its input.

import type { Question } from '@phone-bench/core';

/** A JSON schema, as far as the tools use one. */
export type Schema = Readonly<Record<string, unknown>>;

/** Asks the person in front of the client. True for yes, false for no; it throws when nobody answers. */
export type AskPerson = (question: Question) => Promise<boolean>;

export interface Tool {
    readonly name: string;
    /** For an agent: English, never translated. */
    readonly description: string;
    readonly inputSchema: Schema;
    /** A tool that is not read-only is listed only with `--allow-write`. */
    readonly readOnly: boolean;
    readonly destructive?: boolean;
    /** `ask` is missing when the client cannot show a question. */
    readonly handler: (args: Record<string, unknown>, ask?: AskPerson) => Promise<unknown> | unknown;
}

/** An object schema. */
export function schema(properties: Record<string, Schema> = {}, required: readonly string[] = []): Schema {
    return { type: 'object', properties, required, additionalProperties: false };
}

/** An optional text argument; an empty one counts as missing. */
export const optionalText = (value: unknown): string | undefined =>
    value === undefined || value === null || value === '' ? undefined : String(value);
