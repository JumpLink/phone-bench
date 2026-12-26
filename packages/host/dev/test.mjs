// Runs the parts of the built test bundle side by side. Prints one line for each part, the whole log of a part
// that failed, and the number of tests.

import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** As many as `PARTS` in src/test.mts; a part that is not there fails. */
const PARTS = 3;
/** The suite itself gives up after five minutes; this is for a process that hangs. */
const LONGEST_MS = 8 * 60_000;

const root = join(import.meta.dirname, '..');
const entry = readFileSync(join(root, 'src/test.mts'), 'utf8');
// A helper of the tests has the name of a spec too, to stay out of the library. It has no tests.
const specs = readdirSync(join(root, 'src'), { recursive: true })
    .filter((file) => /\.spec\.m?ts$/.test(file))
    .map((file) => ({ file, text: readFileSync(join(root, 'src', file), 'utf8') }))
    .filter(({ text }) => /\bdescribe\(/.test(text));
const named = [entry, ...specs.map(({ text }) => text)].flatMap((text) =>
    [...text.matchAll(/^(?:import|export const) (testSuite\w+)/gm)].map(([, name]) => name),
);
const forgotten = [
    ...specs.map(({ file }) => file).filter((file) => !entry.includes(`'./${file.replace(/ts$/, 'js')}'`)),
    // The list `SUITES`; whether each of them is in one part is checked by the parts themselves.
    ...named.filter((name) => !new RegExp(`^    ${name},$`, 'm').test(entry)),
];
if (forgotten.length > 0) {
    console.error(`src/test.mts does not run ${forgotten.join(', ')}`);
    process.exit(1);
}

const running = new Set();
/** The whole group: `gjsify run` starts gjs as a child of its own. */
const stop = (child) => {
    try {
        process.kill(-child.pid, 'SIGKILL');
    } catch {
        // It ended by itself.
    }
};
for (const [signal, code] of Object.entries({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 })) {
    process.on(signal, () => {
        for (const child of running) stop(child);
        process.exit(code);
    });
}

const runPart = (part) =>
    new Promise((resolve) => {
        const start = Date.now();
        const child = spawn('gjsify', ['run', 'test.mjs'], {
            cwd: root,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, PHONE_BENCH_TEST_PART: `${part}/${PARTS}` },
        });
        running.add(child);
        const pieces = [];
        for (const stream of [child.stdout, child.stderr]) stream.on('data', (piece) => pieces.push(piece));
        let late = false;
        const timer = setTimeout(() => {
            late = true;
            stop(child);
        }, LONGEST_MS);
        const end = (how) => {
            clearTimeout(timer);
            running.delete(child);
            const log = Buffer.concat(pieces).toString();
            // eslint-disable-next-line no-control-regex
            const plain = log.replace(/\x1b\[[0-9;]*m/g, '');
            const tests = Number(/(\d+) tests? passed/.exec(plain)?.[1] ?? 0);
            const fault = late ? 'took too long' : (how ?? (tests === 0 ? 'ran no test' : undefined));
            resolve({ part, log, tests, fault, seconds: Math.round((Date.now() - start) / 1000) });
        };
        child.on('error', (error) => end(error.message));
        child.on('close', (code, signal) =>
            end(signal !== null ? `died of ${signal}` : code !== 0 ? `ended with status ${code}` : undefined),
        );
    });

const results = await Promise.all(
    Array.from({ length: PARTS }, async (_none, at) => {
        const result = await runPart(at + 1);
        const { part, tests, fault, seconds } = result;
        console.log(`part ${part}/${PARTS}: ${fault ?? `${tests} tests passed`} (${seconds} s)`);
        return result;
    }),
);
const failed = results.filter(({ fault }) => fault !== undefined);
for (const { part, log, fault } of failed) {
    console.log(`\n---- part ${part}/${PARTS} ${fault} ----\n${log}`);
}
if (failed.length > 0) {
    console.log(`failed: ${failed.map(({ part, fault }) => `part ${part} ${fault}`).join(', ')}`);
    // Not process.exit: a long log would be cut off in a pipe.
    process.exitCode = 1;
} else {
    console.log(`${results.reduce((sum, { tests }) => sum + tests, 0)} tests passed`);
}
