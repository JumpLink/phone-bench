// Quoting for a POSIX shell.

/** Quotes one word for `sh`; a word of plain characters stays as it is (Python's `shlex.quote`). */
export function shellQuote(word: string): string {
    if (word === '') return "''";
    return /[^A-Za-z0-9_@%+=:,./-]/.test(word) ? `'${word.replaceAll("'", `'"'"'`)}'` : word;
}
