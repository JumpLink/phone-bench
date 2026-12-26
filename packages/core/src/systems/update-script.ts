// What the install script of an update writes, read from the script before it runs.
//
// The language is Edify (AOSP, `bootable/recovery/edify`): every value is a text, with or without quotes, and
// everything that acts is a call. The bench knows the calls below. A script with any other one is refused: nobody
// could say then what it writes.

const DEVICE = /^\/dev\/block\/(?:platform\/[\w.-]+(?:\/[\w.-]+)?\/|bootdevice\/)?by-name\/([\w-]+)$/;
/** Partitions inside `super`, which the updater itself puts there. */
const MAPPED = /^\/dev\/block\/mapper\/[\w-]+$/;
/** Only plain names: the updater also knows escapes such as `\\x2e`, and a dot in front could lead out of `/tmp`. */
const TEMPORARY = /^\/tmp(?:\/\w[\w.-]*)+$/;
/** It keeps the files of the person's additions over an update and is part of every LineageOS. */
const KEEPER = '/tmp/install/bin/backuptool.sh';

/** They only look, count or show something. */
const HARMLESS = new Set([
    'abort',
    'assert',
    'concat',
    'getprop',
    'greater_than_int',
    'ifelse',
    'is_substring',
    'less_than_int',
    'map_partition',
    'set_progress',
    'show_progress',
    'sleep',
    'stdout',
    'ui_print',
    'unmap_partition',
]);

type Token = { readonly text: string } | { readonly mark: string };

function tokens(script: string): Token[] {
    const found: Token[] = [];
    const pattern = /\s+|#[^\n]*|"((?:[^"\\]|\\[^])*)"|([\w:/.]+)|(\|\||&&|==|!=|[()!,;+])|([^])/g;
    for (const [whole, quoted, bare, mark, unknown] of script.matchAll(pattern)) {
        if (quoted !== undefined) {
            // A path written with escapes is none the bench wants to guess.
            found.push({ text: quoted.replace(/\\(["\\])/g, '$1') });
        } else if (bare !== undefined) found.push({ text: bare });
        else if (mark !== undefined) found.push({ mark });
        else if (unknown !== undefined) found.push({ mark: whole });
    }
    return found;
}

const isMark = (token: Token | undefined, mark: string): boolean =>
    token !== undefined && 'mark' in token && token.mark === mark;

/** The arguments of the call whose bracket opens at `open`. */
function argumentsAt(all: readonly Token[], open: number): Token[][] {
    const found: Token[][] = [[]];
    let depth = 0;
    for (const token of all.slice(open)) {
        if (isMark(token, '(')) depth += 1;
        if (isMark(token, ')')) depth -= 1;
        if (depth === 0) break;
        if (depth === 1 && isMark(token, ',')) found.push([]);
        else if (depth > 1 || !isMark(token, '(')) found.at(-1)?.push(token);
    }
    return found[0]?.length === 0 ? [] : found;
}

const textOf = (argument: readonly Token[] | undefined): string | undefined => {
    const [token] = argument ?? [];
    return argument?.length === 1 && token !== undefined && 'text' in token ? token.text : undefined;
};

export interface UpdateWrites {
    /** The partitions, `super` for all inside it. */
    readonly partitions: readonly string[];
    /** What the bench cannot follow, as it is in the script. */
    readonly unknown: readonly string[];
}

export function updateWrites(script: string): UpdateWrites {
    const partitions = new Set<string>();
    const unknown = new Set<string>();
    const all = tokens(script);
    /** Undefined for a place nobody can name; empty for one in memory. */
    const place = (argument: readonly Token[] | undefined): string | undefined => {
        const [first, open] = argument ?? [];
        if (first !== undefined && 'text' in first && first.text === 'map_partition' && isMark(open, '(')) {
            const call = argumentsAt(argument ?? [], 1);
            // Nothing may follow the call: `map_partition("x") + "y"` is another place.
            const whole = (argument ?? []).length === 4;
            return whole && textOf(call[0]) !== undefined ? 'super' : undefined;
        }
        const path = textOf(argument) ?? '';
        if (TEMPORARY.test(path)) return '';
        return MAPPED.test(path) ? 'super' : DEVICE.exec(path)?.[1];
    };
    all.forEach((token, at) => {
        if (!('text' in token)) {
            if (!/^(?:\|\||&&|==|!=|[()!,;+])$/.test(token.mark)) unknown.add(token.mark);
            return;
        }
        if (!isMark(all[at + 1], '(')) return;
        const name = token.text;
        const given = argumentsAt(all, at + 1);
        const writes = (argument: readonly Token[] | undefined): void => {
            const target = place(argument);
            if (target === undefined) unknown.add(name);
            else if (target !== '') partitions.add(target);
        };
        if (HARMLESS.has(name)) return;
        switch (name) {
            case 'package_extract_file':
                // With one argument it is a value for another call.
                if (given.length > 1) writes(given[1]);
                return;
            case 'package_extract_dir':
                if (place(given[1]) !== '') unknown.add(name);
                return;
            case 'set_metadata':
            case 'set_metadata_recursive':
                if (place(given[0]) !== '') unknown.add(name);
                return;
            case 'update_dynamic_partitions':
                partitions.add('super');
                return;
            case 'block_image_update':
                writes(given[0]);
                return;
            case 'write_raw_image':
                writes(given[1]);
                return;
            case 'run_program':
                if (textOf(given[0]) === KEEPER && place(given[2]) === 'super') partitions.add('super');
                else unknown.add(`${name} ${textOf(given[0]) ?? ''}`.trim());
                return;
            default:
                unknown.add(name);
        }
    });
    return { partitions: [...partitions], unknown: [...unknown] };
}

/** What an update of the second Android may write: its own system, and the images the bench puts back. */
export const isOwnPartition = (name: string): boolean =>
    /^(?:super|boot|dtbo|recovery|vbmeta(?:_\w+)?)$/.test(name);
