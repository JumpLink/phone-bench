// A TCP server on localhost for the tests of the console's network channels.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** What the server does with one line: text to send back, or `close` to hang up. */
export type Answer = (line: string, raw: string) => string | undefined | { close: true };

export class FakeServer {
    /** Every line that arrived, with its line end. */
    readonly raw: string[] = [];
    readonly port: number;
    private readonly service = new Gio.SocketService();
    private readonly open: Gio.SocketConnection[] = [];

    constructor(answer: Answer, greeting = '') {
        this.port = this.service.add_any_inet_port(null);
        this.service.connect('incoming', (_service: Gio.SocketService, connection: Gio.SocketConnection) => {
            this.open.push(connection);
            this.serve(connection, answer, greeting);
            return true;
        });
        this.service.start();
    }

    get lines(): string[] {
        return this.raw.map((line) => line.trimEnd());
    }

    /** Waits until `count` lines arrived: input commands have no answer to wait for. */
    async received(count: number): Promise<string[]> {
        for (let i = 0; i < 200 && this.raw.length < count; i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        return this.raw;
    }

    close(): void {
        this.service.stop();
        this.service.close();
        for (const connection of this.open) connection.close(null);
    }

    private serve(connection: Gio.SocketConnection, answer: Answer, greeting: string): void {
        const output = connection.get_output_stream();
        const send = (text: string) => void output.write_all(new TextEncoder().encode(text), null);
        const input = new Gio.DataInputStream({ base_stream: connection.get_input_stream() });
        if (greeting !== '') send(greeting);
        const next = (): void =>
            input.read_line_async(GLib.PRIORITY_DEFAULT, null, (_source, result) => {
                try {
                    const [bytes] = input.read_line_finish(result);
                    if (bytes === null) return;
                    // DataInputStream drops the "\n" and keeps the "\r".
                    const raw = `${new TextDecoder().decode(bytes)}\n`;
                    this.raw.push(raw);
                    const reply = answer(raw.trimEnd(), raw);
                    if (typeof reply === 'object') {
                        connection.close(null);
                        return;
                    }
                    if (reply !== undefined) send(reply);
                    next();
                } catch {
                    // The client hung up.
                }
            });
        next();
    }
}

/** A port nobody listens on. */
export function closedPort(): number {
    const server = new FakeServer(() => undefined);
    server.close();
    return server.port;
}

/** Runs `work` in a fresh directory that holds every XDG directory. */
export async function inHome(work: (home: string) => Promise<void> | void): Promise<void> {
    const home = mkdtempSync(join(tmpdir(), 'phone-bench-switch-link-'));
    const names = ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR'];
    const saved = names.map((name) => GLib.getenv(name));
    GLib.setenv('XDG_CONFIG_HOME', join(home, 'config'), true);
    GLib.setenv('XDG_CACHE_HOME', join(home, 'cache'), true);
    GLib.setenv('XDG_RUNTIME_DIR', home, true);
    try {
        await work(home);
    } finally {
        names.forEach((name, i) => {
            const value = saved[i];
            if (value === null || value === undefined) GLib.unsetenv(name);
            else GLib.setenv(name, value, true);
        });
        rmSync(home, { recursive: true, force: true });
    }
}

/** The error `action` ends with. */
export async function caught(action: () => unknown): Promise<Error> {
    try {
        await action();
    } catch (error) {
        return error as Error;
    }
    return new Error('no error');
}
