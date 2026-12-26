// The log a Qualcomm bootloader keeps of its own starts: `UefiLog0.txt` to `UefiLog4.txt` in the FAT of the
// partition `logfs`, 0 is the newest.
//
// WHY. A bootloader that refuses an image says so nowhere else: the phone just stays in fastboot. The log also
// holds the serial number, the number of the chip and a token, so nothing of it is stored or shown uncleaned.

import { _, fmt } from '../i18n.js';
import { cleanKeptLog } from './boot-try.js';
import { isFat, readFat } from './files/fat.js';
import { damaged, joined } from './files/image.js';
import type { ImageSource } from './files/image.js';

export const BOOTLOADER_LOG_PARTITION = 'logfs';
/** Real ones have 8 MB. */
export const LARGEST_LOG_PARTITION = 64 * 1024 * 1024;
const LARGEST_LOG = 4 * 1024 * 1024;
const LOG_NAME = /(?:^|\/)UefiLog(\d)\.txt$/i;
const STORED_NAME = /^bootloader-log-(\d)\.txt$/;

export interface BootloaderLog {
    /** How many starts ago; 0 is the newest. */
    readonly start: number;
    /** Without what names this one phone. */
    readonly text: string;
}

export const bootloaderLogFile = ({ start }: Pick<BootloaderLog, 'start'>): string =>
    `bootloader-log-${start}.txt`;

/** The start a stored file is the log of; undefined for every other file. */
export function bootloaderLogStart(file: string): number | undefined {
    const start = STORED_NAME.exec(file)?.[1];
    return start === undefined ? undefined : Number(start);
}

const OWN =
    '(?:serial(?:[ _-]?(?:no|num(?:ber)?))?|(?:cpu|chip|soc)[ _-]?(?:id|serial)|token|imei|meid)\\w*["\']?';
const SETTING = new RegExp(`(${OWN}[ \\t]*=[ \\t]*["']?)([^\\s"',]+)`, 'gi');
/** `Serial Number: …` and `token …`: the rest of the line goes, because nobody knows where the value ends. */
const SENTENCE = new RegExp(
    `(${OWN}(?:[ \\t]*:[ \\t]*|[ \\t]+))(?![ \\t=:])(?=[^\\r\\n]*\\d)([^\\r\\n]+)`,
    'gi',
);
const SHORTEST_VALUE = 6;
const MOST_VALUES = 1000;
/** Only a long line, such as the command line, is broken; a short one ends where its value ends. */
const WRAPPED = /([^\r\n]{100})[\r\n]+/g;

/** What stands behind the names, in each form it can be repeated in. */
function ownValues(text: string): string[] {
    const found = [
        ...[...text.matchAll(SETTING)].map(([, , value = '']) => value),
        ...[...text.matchAll(SENTENCE)].flatMap(([, , rest = '']) => rest.split(/[^\w+/-]+/)),
    ];
    return found
        .flatMap((value) => [value, value.replace(/^0x/i, ''), value.replace(/^0x0*/i, '')])
        .filter((value) => value.length >= SHORTEST_VALUE && /\d/.test(value) && new Set(value).size > 3);
}

/** The value in any case, also where the log breaks a long line in the middle of it. */
const anywhere = (value: string): string =>
    [...value].map((letter) => letter.replace(/[\\^$.*+?()[\]{}|/-]/, '\\$&')).join('[\\r\\n]*');

/**
 * The logs of one phone without what names it, also where a value stands without its name. A value that one log
 * names goes out of all of them.
 */
export function cleanBootloaderLogs(texts: readonly string[], secrets: readonly string[] = []): string[] {
    const values = [
        ...new Set([
            ...secrets.filter(({ length }) => length >= 4),
            ...texts.flatMap((text) => [...ownValues(text), ...ownValues(text.replace(WRAPPED, '$1'))]),
        ]),
    ].sort((a, b) => b.length - a.length);
    // To leave some of them in would be worse than to have no log.
    if (values.length > MOST_VALUES) throw damaged();
    const pattern = values.length === 0 ? undefined : new RegExp(values.map(anywhere).join('|'), 'gi');
    return texts.map((text) => {
        const clean = pattern === undefined ? text : text.replace(pattern, '<removed>');
        return cleanKeptLog(clean.replace(SETTING, '$1<removed>').replace(SENTENCE, '$1<removed>'), secrets);
    });
}

/** The logs in the image of the partition, the newest first. None when it holds no FAT or no logs. */
export function readBootloaderLogs(image: ImageSource, secrets: readonly string[] = []): BootloaderLog[] {
    if (!isFat(image)) return [];
    const logs = readFat(image)
        .flatMap(({ path, bytes, content }): BootloaderLog[] => {
            const start = LOG_NAME.exec(path)?.[1];
            if (start === undefined || content === undefined || bytes > LARGEST_LOG) return [];
            // The bootloader makes the file larger than what it writes into it.
            const text = new TextDecoder().decode(joined(content(), bytes)).replace(/\0+/g, '');
            return text.trim() === '' ? [] : [{ start: Number(start), text }];
        })
        .sort((a, b) => a.start - b.start);
    const clean = cleanBootloaderLogs(
        logs.map(({ text }) => text),
        secrets,
    );
    return logs.map(({ start }, index) => ({ start, text: clean[index] ?? '' }));
}

const AVB_ERROR = /avb_\w+\.c\b.*?\bERROR:\s*(?:(\w+):\s*)?(?:Error verifying vbmeta image:\s*)?(.+)$/i;
/** An unlocked phone writes these in every start, also in one that works. */
const ALWAYS_THERE = /\bOK_NOT_SIGNED\b|\bPublic key used to sign data rejected\b/i;
const NO_TREE = /\bDevice Tree blob not found\b|\bDtbo hdr magic mismatch\b/i;
const LOAD_FAILED = /\bLoadImageAndAuth failed:?\s*(.*)$/i;
const WAY = /\b(?:Booting Into (Recovery|Mission) Mode|(Launching fastboot))\b/i;
const OVERLAY_TIME = /\boverlay\b.*\btime\b|\btime\b.*\boverlay\b/i;
const MOST_LINES = 8;
const LONGEST_LINE = 200;
const LONGEST_COMMAND_LINE = 4000;
/** The bootloader cuts its lines after 255 letters. Cleaning can make such a line some letters shorter. */
const CUT_BY_BOOTLOADER = 235;

const cut = (line: string, longest: number): string =>
    line.length > longest ? `${line.slice(0, longest)}…` : line;

const linesOf = (text: string): string[] =>
    text
        .split(/[\r\n]+/)
        .map((line) => line.replace(/\p{Cc}/gu, ' ').trim())
        .filter(Boolean);

type Way = 'recovery' | 'system' | 'fastboot';

/** The last way it named: one that fails to load a system goes into fastboot after it. */
function wayOf(lines: readonly string[]): Way | undefined {
    const last = lines.filter((line) => WAY.test(line)).at(-1) ?? '';
    const [, mode, fastboot] = WAY.exec(last) ?? [];
    if (fastboot !== undefined) return 'fastboot';
    return mode === undefined ? undefined : mode.toLowerCase() === 'recovery' ? 'recovery' : 'system';
}

/**
 * Why a start failed, in words. A missing device tree wins: the errors of the check stand before it, and an
 * unlocked phone goes on after them.
 */
function refusalIn({ start, text }: BootloaderLog): string[] {
    const lines = linesOf(text).filter((line) => !ALWAYS_THERE.test(line));
    const fell = wayOf(lines) === 'fastboot';
    const shown = lines
        .filter((line) => [NO_TREE, AVB_ERROR, LOAD_FAILED, WAY].some((pattern) => pattern.test(line)))
        .slice(0, MOST_LINES)
        .map((line) => `  ${cut(line, LONGEST_LINE)}`);
    if (fell && lines.some((line) => NO_TREE.test(line))) {
        const recovery = lines.some((line) => WAY.exec(line)?.[1]?.toLowerCase() === 'recovery');
        return [
            fmt(
                recovery
                    ? _(
                          'In start {number} (0 is the newest) the bootloader found no device tree it can use for the image in recovery: an image for recovery must bring its own dtbo (recovery_dtbo).',
                      )
                    : _(
                          'In start {number} (0 is the newest) the bootloader found no device tree it can use for the image.',
                      ),
                { number: start },
            ),
            ...shown,
        ];
    }
    const error = lines.map((line) => AVB_ERROR.exec(line)).find((match) => match !== null);
    const failed = lines.map((line) => LOAD_FAILED.exec(line)).find((match) => match !== null);
    if (failed === undefined && (error === undefined || !fell)) return [];
    const [, partition, reason = failed?.[1] || '-'] = error ?? [];
    const said = { number: start, partition, reason: cut(reason.replace(/\.$/, ''), LONGEST_LINE) };
    return [
        partition === undefined
            ? fmt(_('In start {number} (0 is the newest) the bootloader refused an image: {reason}.'), said)
            : fmt(
                  _(
                      'In start {number} (0 is the newest) the bootloader refused the image for {partition}: {reason}.',
                  ),
                  { ...said, partition },
              ),
        ...shown,
    ];
}

/**
 * Why the bootloader refused an image, from the newest log that says so: a sentence and its lines. Logs of
 * more than `oldest` starts ago do not count.
 */
export function bootloaderRefusal(
    logs: readonly BootloaderLog[],
    oldest = Number.POSITIVE_INFINITY,
): string[] {
    for (const log of logs) {
        const found = log.start <= oldest ? refusalIn(log) : [];
        if (found.length > 0) return found;
    }
    return [];
}

/** What to show of the logs: the last refusal, and how the newest start went. */
export function bootloaderExtract(logs: readonly BootloaderLog[]): string[] {
    const newest = logs.find(({ start }) => start === 0);
    const lines = newest === undefined ? [] : linesOf(newest.text);
    const ways: Readonly<Record<Way, () => string>> = {
        recovery: () => _('At its newest start the bootloader started the recovery.'),
        system: () => _('At its newest start the bootloader started the installed system.'),
        fastboot: () => _('At its newest start the bootloader went into fastboot.'),
    };
    const way = wayOf(lines);
    const overlay = lines.find((line) => OVERLAY_TIME.test(line));
    const [commandLine] = lines
        .filter((line) => /\bandroidboot\.\w/.test(line))
        .sort((a, b) => b.length - a.length);
    return [
        ...bootloaderRefusal(logs),
        ...(way === undefined ? [] : [ways[way]()]),
        ...(overlay === undefined ? [] : [`  ${cut(overlay, LONGEST_LINE)}`]),
        ...(commandLine === undefined ? [] : [`  ${cut(commandLine, LONGEST_COMMAND_LINE)}`]),
        ...(commandLine !== undefined && commandLine.length >= CUT_BY_BOOTLOADER
            ? [
                  _(
                      'The bootloader cuts long lines in its log, so the end of this one can be missing. The whole command line is in kernel.txt of a capture.',
                  ),
              ]
            : []),
    ];
}
