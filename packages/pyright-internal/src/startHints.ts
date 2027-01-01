// What the last check can tell the next analyzer process before that process has loaded this bundle.
//
// packages/pyright/index.js reads the hints, finds the edited files and starts one spare worker for each file
// that probably needs checking. Hints only decide what workers do early. The ledger still selects the files,
// and a worker whose assumptions were wrong starts over, so outdated hints cost time and nothing else.
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { ImportLogger } from './analyzer/importLogger';
import { PythonPathResult } from './analyzer/pythonPathUtils';
import { FullAccessHost } from './common/fullAccessHost';
import { PythonVersion } from './common/pythonVersion';
import { ServiceProvider } from './common/serviceProvider';
import { Uri } from './common/uri/uri';

/** A project file, the milliseconds its last check took and the project files it depends on, by index. */
export type OutlineEntry = [file: string, cost: number, imports: number[]];

/** Answers of the Python interpreter by question. */
export type InterpreterAnswers = Record<string, unknown>;

/** A file that a spare worker checks while its parent is still planning. */
export interface FirstFile {
    file: string;
    /** Project files that it imports. */
    imports: string[];
}

interface LoadedHints {
    path: string;
    interpreter?: InterpreterAnswers;
    first: FirstFile[];
    stale: boolean;
}

// Set by packages/pyright/index.js.
const host = globalThis as { pyrighterStartHints?: LoadedHints };

export function getStartHints() {
    return host.pyrighterStartHints;
}

/** Records what the interpreter reports, or repeats what it reported to an earlier process. */
export class HintedHost extends FullAccessHost {
    constructor(
        serviceProvider: ServiceProvider,
        private readonly _seen: InterpreterAnswers,
        private readonly _known: InterpreterAnswers = {}
    ) {
        super(serviceProvider);
    }

    override getPythonSearchPaths(pythonPath?: Uri, importLogger?: ImportLogger, cwd?: Uri): PythonPathResult {
        const question = JSON.stringify(['paths', pythonPath?.key, cwd?.key]);
        const known = this._known[question] as { paths: string[]; prefix?: string } | undefined;
        if (known) {
            return {
                paths: known.paths.map((p) => Uri.parse(p, this.serviceProvider)),
                prefix: known.prefix === undefined ? undefined : Uri.parse(known.prefix, this.serviceProvider),
            };
        }
        const result = super.getPythonSearchPaths(pythonPath, importLogger, cwd);
        this._seen[question] = { paths: result.paths.map((p) => p.toString()), prefix: result.prefix?.toString() };
        return result;
    }

    override getPythonVersion(pythonPath?: Uri, importLogger?: ImportLogger): PythonVersion | undefined {
        const question = JSON.stringify(['version', pythonPath?.key]);
        const known = this._known[question] as PythonVersion | undefined;
        if (known) {
            return known;
        }
        const result = super.getPythonVersion(pythonPath, importLogger);
        this._seen[question] = result;
        return result;
    }
}

/** Whether workers that relied on the hinted answers have the same configuration as this process. */
export function confirmInterpreter(seen: InterpreterAnswers) {
    return JSON.stringify(seen) === JSON.stringify(host.pyrighterStartHints?.interpreter);
}

/** Describes the project for the next process. Call it after replying, because it reads every file's metadata. */
export function saveStartHints(outline: readonly OutlineEntry[], interpreter: InterpreterAnswers) {
    const hints = host.pyrighterStartHints;
    if (!hints) {
        return;
    }
    const temporary = `${hints.path}.${randomUUID()}.tmp`;
    try {
        const describe = (file: string) => {
            const { mtimeMs, size } = fs.statSync(file);
            return [file, mtimeMs, size];
        };
        // A new file changes its folder.
        const folders = new Set(outline.map(([file]) => path.dirname(file)));
        const body = {
            interpreter,
            files: outline.map(([file, cost, imports]) => [...describe(file), cost, imports]),
            folders: Array.from(folders).map(describe),
        };
        fs.writeFileSync(temporary, JSON.stringify(body), { flag: 'wx', mode: 0o600 });
        fs.renameSync(temporary, hints.path);
        hints.stale = false;
    } catch {
        // For example, a file disappeared. The next process starts without this head start.
        fs.rmSync(temporary, { force: true });
    }
}
