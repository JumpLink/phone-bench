// Asks the person at the terminal the one question before something is erased or a foreign image runs.

import { UsageError, _, questionText } from '@phone-bench/core';
import type { Question } from '@phone-bench/core';
import { isInteractive, readAnswer } from '@phone-bench/host';

import type { AskPerson } from './mcp/tool.js';

const YES = ['y', 'yes', 'j', 'ja'];

/** Returns only after a yes. Enter, Ctrl+D and everything else is a no. */
export function requireYes(
    question: Question,
    read: (prompt: string) => string | undefined = readAnswer,
    interactive: boolean = isInteractive(),
): void {
    if (!interactive) throw new UsageError(_('this needs the yes of a person; run it at a terminal'));
    const answer = read(`${questionText(question)}\n\n${question.yes}? ${_('[y/N]')} `);
    if (answer === undefined || !YES.includes(answer.trim().toLowerCase())) throw notConfirmed();
}

/**
 * The confirm text a destructive MCP call may go on with, or undefined when
 * nobody has agreed yet. A person who can be asked is always asked: a text
 * from the agent never takes the place of their yes.
 */
export async function consent(
    ask: AskPerson | undefined,
    given: string | undefined,
    { question, confirm }: { readonly question: Question; readonly confirm: string },
): Promise<string | undefined> {
    if (ask === undefined) return given;
    if (!(await ask(question))) throw notConfirmed();
    return confirm;
}

export const notConfirmed = (): UsageError => new UsageError(_('the answer was no; nothing was changed'));
