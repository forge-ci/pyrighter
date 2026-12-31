// A single broker owns this pipe and serializes checks. No application
// request can change the analyzer arguments, working directory or environment.
import { createInterface } from 'readline';
import { format } from 'util';

import { PersistentAnalysis } from './analysisCache';
import { saveCodeCache, setCodeCachePath } from './codeCache';
import { takeSpareWorkers } from './spareWorkers';

// Node's Console class is unavailable in a process restored from a startup snapshot.
function captureConsole(stdout: (text: string) => void, stderr: (text: string) => void): Console {
    const out = (...args: unknown[]) => stdout(format(...args) + '\n');
    const err = (...args: unknown[]) => stderr(format(...args) + '\n');
    return Object.assign(Object.create(global.console), {
        log: out,
        info: out,
        debug: out,
        error: err,
        warn: err,
        trace: err,
    });
}

export async function serve(run: (state: PersistentAnalysis) => Promise<number>) {
    const [directory, id, codeCache] = process.argv.splice(2, 4).slice(1);
    setCodeCachePath(codeCache);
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
            global.console = captureConsole(
                (text) => (reply.stdout += text),
                (text) => (reply.stderr += text)
            );
            try {
                state.mode = 'cold';
                reply.status = await run(state);
                reply.mode = state.mode;
            } catch (error) {
                reply.stderr += 'Pyrighter daemon analysis failed: ' + String(error) + '\n';
            } finally {
                takeSpareWorkers(0);
                global.console = original;
                process.stdout.write = stdout;
                process.stderr.write = stderr;
                process.exitCode = 0;
            }
            if (reply.status > 1) {
                state.clear();
            }
            process.stdout.write(JSON.stringify(reply) + '\n');
            if (reply.status <= 1 && state.checkedInProcess) {
                // After the reply, so the caller does not wait for it.
                setImmediate(saveCodeCache);
            }
        }
    } finally {
        state.clear();
    }
}
