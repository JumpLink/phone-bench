// Reads published indexes. They come from the network: a field that is not what it should be drops the
// entry, and with it the release.

type Fields = Readonly<Record<string, unknown>>;

export function parseJson(text: string | undefined): unknown {
    if (text === undefined) return undefined;
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

const isFields = (value: unknown): value is Fields =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

export const fields = (value: unknown): Fields => (isFields(value) ? value : {});

export const list = (value: unknown): readonly Fields[] =>
    Array.isArray(value) ? value.filter(isFields) : [];

export const str = (value: unknown): string => (typeof value === 'string' ? value : '');

export const size = (value: unknown): { readonly size?: number } =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? { size: value } : {};

/** The date part of an ISO time, or nothing. */
export const isoDate = (value: unknown): string => /^\d{4}-\d{2}-\d{2}/.exec(str(value))?.[0] ?? '';

export const isSha256 = (value: unknown): value is string =>
    typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
