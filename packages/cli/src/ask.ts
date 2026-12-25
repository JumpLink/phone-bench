// Asks the person at the terminal the one question before something is erased.

import { UsageError, _, questionText } from '@phone-bench/core';
import type { Question } from '@phone-bench/core';
import { isInteractive, readAnswer } from '@phone-bench/host';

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

export const notConfirmed = (): UsageError => new UsageError(_('the answer was no; nothing was changed'));
