// The file counts of a snapshot, to check a restore.

export type Counts = Readonly<Record<string, number>>;

/** Reads the `name number` lines the counting script prints. */
export function parseCounts(text: string): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const line of text.split('\n')) {
        const parts = line.trim().split(/\s+/);
        if (parts.length === 2 && /^\d+$/.test(parts[1] as string))
            counts[parts[0] as string] = Number(parts[1]);
    }
    return counts;
}

export interface CountRow {
    readonly name: string;
    readonly before: number;
    readonly after: number | null;
    readonly ok: boolean;
}

/** Each count after is at least the snapshot's: a new install adds files of its own, it may not lose any. */
export function compareCounts(before: Counts, after: Counts): { ok: boolean; rows: CountRow[] } {
    const rows = Object.keys(before)
        .sort()
        .map((name) => {
            const had = before[name] as number;
            const has = after[name] ?? null;
            return { name, before: had, after: has, ok: has !== null && has >= had };
        });
    return { ok: rows.every((row) => row.ok), rows };
}
