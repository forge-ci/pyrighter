/* Optional CLI accelerator. The ordinary watcher remains authoritative for
 * additions, removals, configuration changes and recovery after overflow. */
import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { homedir } from 'os';
import { isAbsolute, join } from 'path';
import { createInterface } from 'readline';

import { NoErrorConsole } from './console';
import { FileWatcher } from './fileWatcher';

export function watchSourceEdits(
    roots: string[],
    onBatch: (paths: string[]) => void,
    output: NoErrorConsole
): FileWatcher | undefined {
    const name = process.platform === 'win32' ? 'pyrighter-watch.exe' : 'pyrighter-watch';
    // Never search a project's working directory or its PATH for executables.
    const executable = process.env.PYRIGHTER_WATCH_BINARY ?? join(homedir(), '.cargo', 'bin', name);
    if (!executable || !isAbsolute(executable) || !existsSync(executable)) {
        return undefined;
    }

    try {
        const child = spawn(executable, roots, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
        let closed = false;
        const lines = createInterface({ input: child.stdout });
        const close = () => {
            if (!closed) {
                closed = true;
                lines.close();
                child.stdin.destroy();
                child.kill();
            }
        };
        const fallback = () => {
            if (!closed) {
                output.warn('Native source watcher stopped. Continuing with the standard watcher.');
                close();
            }
        };
        child.on('error', fallback);
        child.on('exit', fallback);
        child.stdout.on('error', fallback);
        lines.on('line', (line) => {
            if (closed) {
                return;
            }
            let paths: unknown;
            try {
                paths = JSON.parse(line);
            } catch {
                fallback();
                return;
            }
            if (!Array.isArray(paths) || !paths.every((p) => typeof p === 'string' && isAbsolute(p))) {
                fallback();
            } else if (paths.length === 0) {
                output.info('Native zccache source watcher ready');
            } else {
                onBatch(paths);
            }
        });
        return { close };
    } catch {
        output.warn('Could not start native source watcher. Continuing with the standard watcher.');
        return undefined;
    }
}
