// A single broker owns this pipe and serializes checks. A request carries its caller's environment.
// It cannot change the analyzer arguments or working directory.
import * as os from 'os';
import { createInterface } from 'readline';
import { format } from 'util';

import { PersistentAnalysis } from './analysisCache';
import { saveCodeCache, setCodeCachePath } from './codeCache';
import { takeSpareWorkers } from './spareWorkers';

// Collects console output for the reply instead of the broker's pipe.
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

// Reuse one analyzer for callers with different environments. Interpreter discovery reads the current one.
export function replaceEnvironment(env: Record<string, string>) {
    for (const name of Object.keys(process.env)) {
        if (!(name in env)) {
            delete process.env[name];
        }
    }
    Object.assign(process.env, env);
}

const workerBytes = 600 * 1024 * 1024;

// Warm workers check an edit several times faster than new ones. Keep a few while they fit in a small share
// of the memory that is available now, which also accounts for the analyzers of other workspaces.
export function idleWorkerCount(availableBytes: number) {
    return Math.min(4, Math.floor((availableBytes * 0.05) / workerBytes));
}

export async function serve(run: (state: PersistentAnalysis) => Promise<number>) {
    const [directory, id, codeCache] = process.argv.splice(2, 4).slice(1);
    setCodeCachePath(codeCache);
    const state = new PersistentAnalysis(directory, id);
    const requests = createInterface({ input: process.stdin });
    try {
        for await (const command of requests) {
            if (command === 'trim') {
                // The ledger has the results, so leaving only costs the next check its warm start.
                const keep = idleWorkerCount(os.freemem());
                state.trim(keep);
                process.stdout.write(keep ? 'keep\n' : 'exit\n');
                continue;
            }
            if (!command.startsWith('check ')) {
                throw new Error('Invalid broker request');
            }
            replaceEnvironment(JSON.parse(command.slice('check '.length)));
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
            state.save();
            if (reply.status <= 1 && state.checkedInProcess) {
                // After the reply, so the caller does not wait for it.
                setImmediate(saveCodeCache);
            }
        }
    } finally {
        state.clear();
    }
}
