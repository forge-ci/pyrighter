// CLI-only input journal. Replaying negative lookups and directory listings is
// essential: a new module can change resolution without changing an old file.
import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { AnalyzerService } from './analyzer/service';
import { StandardConsole } from './common/console';
import { FileDiagnostics } from './common/diagnosticSink';
import { FileSystem, Stats } from './common/fileSystem';
import { RealTempFile } from './common/realFileSystem';
import { Uri } from './common/uri/uri';

export function digest(value: string | Buffer) {
    return createHash('sha256').update(value).digest('hex');
}

type Operation =
    | 'readFileSync'
    | 'existsSync'
    | 'statSync'
    | 'readdirEntriesSync'
    | 'readdirSync'
    | 'realpathSync'
    | 'realCasePath';
type Input = [Operation, string, string];
const operations = new Set<Operation>([
    'readFileSync',
    'existsSync',
    'statSync',
    'readdirEntriesSync',
    'readdirSync',
    'realpathSync',
    'realCasePath',
]);

function kind(stat: Pick<Stats, 'isFile' | 'isDirectory' | 'isSymbolicLink'>) {
    return stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'link' : 'special';
}

function fingerprint(op: Operation, value: unknown): string {
    switch (op) {
        case 'readFileSync':
            return digest(value as string | Buffer);
        case 'statSync':
            return kind(value as Stats);
        case 'existsSync':
            return String(value);
        case 'realpathSync':
        case 'realCasePath':
            return (value as Uri).key;
        case 'readdirSync':
            return digest(JSON.stringify(value));
        case 'readdirEntriesSync':
            return digest(JSON.stringify((value as fs.Dirent[]).map((d) => [d.name, kind(d)])));
    }
}

function failure(error: unknown) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' || (error as NodeJS.ErrnoException)?.code === 'ENOTDIR'
        ? 'absent'
        : undefined;
}

export class InputJournal {
    private readonly _inputs = new Map<string, Input>();
    valid = true;

    // Record below Pyright's virtual mappings to observe the actual backing
    // files. Hash the bytes returned to the analyzer, not a later re-read.
    observe(real: FileSystem): FileSystem {
        return new Proxy(real, {
            get: (target, key) => {
                const op = key as Operation;
                const method = Reflect.get(target, key);
                if (!operations.has(op)) {
                    if (['readFile', 'readFileText', 'createReadStream', 'writeFileSync'].includes(String(key))) {
                        return (...args: unknown[]) => {
                            this.valid = false;
                            return Reflect.apply(method, target, args);
                        };
                    }
                    return method;
                }
                return (uri: Uri, ...args: unknown[]) => {
                    const file = uri.getFilePath();
                    if (
                        !file ||
                        !path.isAbsolute(file) ||
                        /\.(zip|egg|jar)[\\/]/i.test(file) ||
                        (/\.(zip|egg|jar)$/i.test(file) && fs.existsSync(file))
                    ) {
                        this.valid = false;
                    }
                    let result: unknown;
                    try {
                        result = Reflect.apply(method, target, [uri, ...args]);
                    } catch (error) {
                        const missing = failure(error);
                        if (missing) {
                            this._record(op, file, missing);
                        } else {
                            this.valid = false;
                        }
                        throw error;
                    }
                    this._record(op, file, fingerprint(op, result));
                    return result;
                };
            },
        });
    }

    drain() {
        const entries = this.snapshot();
        this._inputs.clear();
        return this.valid ? entries : undefined;
    }

    merge(inputs: Input[] | undefined) {
        if (!inputs) {
            this.valid = false;
            return;
        }
        for (const entry of inputs) {
            this._record(...entry);
        }
    }

    snapshot(): Input[] {
        return Array.from(this._inputs.values());
    }

    // Discovery has already read some of these inputs this request. Reuse
    // those fingerprints across the live program and all disk candidates.
    replay(op: Operation, file: string, real: FileSystem, temp: RealTempFile) {
        const previous = this._inputs.get(op + ':' + file);
        if (previous) {
            return previous[2];
        }
        const uri = Uri.file(file, temp);
        let current: string | undefined;
        try {
            current = fingerprint(op, real[op](uri));
        } catch (error) {
            current = failure(error);
        }
        if (current !== undefined) {
            this._record(op, file, current);
        }
        return current;
    }

    // An edit will be read again during analysis. Never promote a pre-edit
    // digest to the new snapshot.
    hasRead(file: string) {
        return this._inputs.has('readFileSync:' + file);
    }

    forget(file: string) {
        this._inputs.delete('readFileSync:' + file);
    }

    private _record(op: Operation, file: string, hash: string) {
        const key = op + ':' + file;
        const prior = this._inputs.get(key);
        if (prior && prior[2] !== hash) {
            this.valid = false;
        }
        this._inputs.set(key, [op, file, hash]);
    }
}

function changes(inputs: Input[], checked: InputJournal, real: FileSystem, temp: RealTempFile): Uri[] | undefined {
    const edits: Uri[] = [];
    for (const [op, file, previous] of inputs) {
        if (!operations.has(op) || !path.isAbsolute(file)) {
            return undefined;
        }
        const current = checked.replay(op, file, real, temp);
        if (current === undefined) {
            return undefined;
        }
        if (current !== previous) {
            if (op !== 'readFileSync' || previous === 'absent' || current === 'absent' || !file.endsWith('.py')) {
                return undefined;
            }
            edits.push(Uri.file(file, temp));
        }
    }
    return edits;
}

interface Snapshot {
    inputs: Input[];
    diagnostics: unknown[];
}

const maxBytes = 16 * 1024 * 1024;

class DiagnosticStore {
    constructor(private _directory: string) {}

    get(key: string, checked: InputJournal, real: FileSystem, temp: RealTempFile) {
        try {
            for (const name of this._entries()
                .filter((n) => n.startsWith(key + '-'))
                .slice(0, 4)) {
                const file = path.join(this._directory, name);
                const stat = fs.lstatSync(file);
                if (!stat.isFile() || stat.size > maxBytes) {
                    continue;
                }
                const bytes = fs.readFileSync(file);
                if (name !== key + '-' + digest(bytes) + '.json') {
                    continue;
                }
                const snapshot: Snapshot = JSON.parse(bytes.toString());
                if (snapshot.inputs.length && changes(snapshot.inputs, checked, real, temp)?.length === 0) {
                    return snapshot.diagnostics.map(FileDiagnostics.fromJsonObj);
                }
            }
        } catch {
            // Concurrent eviction, malformed data, and unavailable storage are misses.
        }
        return undefined;
    }

    put(key: string, inputs: Input[], diagnostics: readonly FileDiagnostics[]) {
        const temporary = path.join(this._directory, randomUUID() + '.tmp');
        try {
            const data = JSON.stringify({ inputs, diagnostics: diagnostics.map(FileDiagnostics.toJsonObj) });
            if (Buffer.byteLength(data) > maxBytes) {
                return;
            }
            fs.writeFileSync(temporary, data, { flag: 'wx', mode: 0o600 });
            fs.renameSync(temporary, path.join(this._directory, key + '-' + digest(data) + '.json'));
            let total = 0;
            let matching = 0;
            for (const name of this._entries()) {
                const file = path.join(this._directory, name);
                if (
                    (name.startsWith(key + '-') && ++matching > 4) ||
                    (total += fs.statSync(file).size) > 128 * 1024 * 1024
                ) {
                    fs.unlinkSync(file);
                }
            }
        } catch {
            // Cache failures must not affect the result of a check.
            try {
                fs.unlinkSync(temporary);
            } catch {
                /* Nothing to clean up. */
            }
        }
    }

    private _entries() {
        return fs
            .readdirSync(this._directory)
            .filter((n) => /^[a-f0-9]{64}-[a-f0-9]{64}\.json$/.test(n))
            .map((name) => ({ name, time: fs.statSync(path.join(this._directory, name)).mtimeMs }))
            .sort((a, b) => b.time - a.time)
            .map((e) => e.name);
    }
}

export interface AnalysisPool {
    assertHealthy(): void;
    analyze(edits?: Uri[]): Promise<FileDiagnostics[]>;
    close(): void;
}

interface LiveAnalysis {
    pool?: AnalysisPool;
    key: string;
    service: AnalyzerService;
    journal: InputJournal;
    temp: RealTempFile;
    diagnostics: readonly FileDiagnostics[];
    output: StandardConsole;
}

export class PersistentAnalysis {
    private _live?: LiveAnalysis;
    private readonly _store: DiagnosticStore;
    mode = 'cold';

    constructor(directory: string, private _identity: string) {
        this._store = new DiagnosticStore(directory);
    }

    clear() {
        this._live?.pool?.close();
        this._live?.service.dispose();
        this._live?.temp.dispose();
        this._live = undefined;
    }

    // Recreate configuration, interpreter discovery and source enumeration on
    // every request. Only retain the expensive bound program and diagnostics.
    async check(
        service: AnalyzerService,
        journal: InputJournal,
        real: FileSystem,
        temp: RealTempFile,
        output: StandardConsole,
        createPool: (() => AnalysisPool) | undefined,
        report: (diagnostics: readonly FileDiagnostics[], count: number) => number
    ): Promise<number> {
        const program = service.backgroundAnalysisProgram.program;
        const files = program
            .getSourceFileInfoList()
            .filter((f) => f.isTracked)
            .map((f) => f.uri.key);
        const searchPaths = service.getImportResolver().getPythonSearchPaths();
        const key = digest(
            JSON.stringify([
                this._identity,
                !!createPool,
                files,
                service.getConfigOptions().defaultPythonVersion,
                searchPaths.map((p) => p.key),
                journal.snapshot(),
            ])
        );
        // Replay into a separate journal so a cache miss cannot add obsolete
        // paths from an older snapshot to the new program.
        const checked = new InputJournal();
        checked.merge(journal.snapshot());
        const live = this._live;
        // Surface lost workers even if discovery would otherwise discard the
        // old program and hide a crash behind an unrelated structural change.
        live?.pool?.assertHealthy();
        let edits =
            live?.key === key && journal.valid && live.journal.valid
                ? changes(live.journal.snapshot(), checked, real, temp)
                : undefined;
        if (
            live &&
            edits?.some((uri) => !live.service.backgroundAnalysisProgram.program.getSourceFileInfo(uri)?.isTracked)
        ) {
            edits = undefined;
        }
        let diagnostics: readonly FileDiagnostics[];
        if (live && edits) {
            diagnostics = live.diagnostics;
            this.mode = 'memory';
            if (edits.length) {
                this.mode = 'incremental';
                edits.forEach((uri) => live.journal.forget(uri.getFilePath()));
                if (live.pool) {
                    diagnostics = await live.pool.analyze(edits);
                } else {
                    const retained = live.service.backgroundAnalysisProgram.program;
                    // The journal already compared content hashes for these paths.
                    retained.markFilesDirty(edits, true);
                    retained.analyze();
                    diagnostics = retained.getDiagnostics(live.service.getConfigOptions(), false);
                }
                if (edits.some((uri) => !live.journal.hasRead(uri.getFilePath()))) {
                    live.journal.valid = false;
                }
                live.diagnostics = diagnostics;
            }
        } else {
            this.clear();
            const saved = journal.valid ? this._store.get(key, checked, real, temp) : undefined;
            if (saved) {
                this.mode = 'disk';
                diagnostics = saved;
            } else {
                this.mode = 'cold';
                const pool = createPool?.();
                this._live = { key, service, journal, temp, diagnostics: [], output, pool };
                if (pool) {
                    diagnostics = await pool.analyze();
                } else {
                    program.analyze();
                    diagnostics = program.getDiagnostics(service.getConfigOptions(), false);
                }
                this._live.diagnostics = diagnostics;
            }
        }
        // The retained analyzer still logs to its original console.
        if (this._live?.output.errorWasLogged) {
            output.errorWasLogged = true;
        }
        const status = report(diagnostics, files.length);
        const active = this._live;
        if (status > 1 || !journal.valid || !active?.journal.valid) {
            this.clear();
        } else if (this.mode === 'cold' || this.mode === 'incremental') {
            this._store.put(key, active.journal.snapshot(), diagnostics);
        }
        if (active?.service !== service) {
            service.dispose();
            temp.dispose();
        }
        return status;
    }
}
