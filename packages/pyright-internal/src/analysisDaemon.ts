// A single broker owns this pipe and serializes checks. No application
// request can change the analyzer arguments, working directory or environment.
import { Console } from 'console';
import { createInterface } from 'readline';
import { Writable } from 'stream';

import { PersistentAnalysis } from './analysisCache';

function capture(append: (text: string) => void) {
    return new Writable({
        write(chunk, encoding, done) {
            append(chunk.toString());
            done();
        },
    });
}

export async function serve(run: (state: PersistentAnalysis) => Promise<number>) {
    const [directory, id] = process.argv.splice(2, 3).slice(1);
    const state = new PersistentAnalysis(directory, id);
    const requests = createInterface({ input: process.stdin });
    try {
        for await (const command of requests) {
            if (command !== 'check') {
                throw new Error('Invalid broker request');
            }
            const reply = { stdout: '', stderr: '', status: 2, mode: 'cold', pid: process.pid };
            const original = global.console;
            const stdout = process.stdout.write;
            const stderr = process.stderr.write;
            // GitHub Actions annotations can bypass console.
            process.stdout.write = (chunk) => {
                reply.stdout += chunk;
                return true;
            };
            process.stderr.write = (chunk) => {
                reply.stderr += chunk;
                return true;
            };
            global.console = new Console({
                stdout: capture((s) => (reply.stdout += s)),
                stderr: capture((s) => (reply.stderr += s)),
                colorMode: false,
            });
            try {
                state.mode = 'cold';
                reply.status = await run(state);
                reply.mode = state.mode;
            } catch (error) {
                reply.stderr += 'Pyrighter daemon analysis failed: ' + String(error) + '\n';
            } finally {
                global.console = original;
                process.stdout.write = stdout;
                process.stderr.write = stderr;
                process.exitCode = 0;
            }
            if (reply.status > 1) {
                state.clear();
            }
            process.stdout.write(JSON.stringify(reply) + '\n');
        }
    } finally {
        state.clear();
    }
}
