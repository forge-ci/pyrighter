// Persistent CLI analysis: a live program for consecutive edits, backed by a ledger of per-file verdicts
// that survives the process.
import { AnalyzerService } from './analyzer/service';
import { CheckLedger, contextDigest, describeModules, LedgerStore, Plan, Subject } from './checkLedger';
import { StandardConsole } from './common/console';
import { FileDiagnostics } from './common/diagnosticSink';
import { FileSystem } from './common/fileSystem';
import { RealTempFile } from './common/realFileSystem';
import { Uri } from './common/uri/uri';
import { changes, digest, InputJournal } from './inputJournal';
import { WARM_WORKER_BACKLOG_MS } from './pyrighterThreads';
import { takeSpareWorkers } from './spareWorkers';
import { getStartHints, InterpreterAnswers, saveStartHints } from './startHints';
import { CheckReport, PoolSetup, WorkerPool } from './workerPool';

/** How one request schedules its work. */
export interface Scheduler {
    /** Workers to use for the whole project or for a selection, or 0 to stay in this process. */
    workers(selection: Plan | undefined): number;
    /** Workers use the temporary directory for as long as they keep this configuration. */
    setup(temp: RealTempFile): PoolSetup;
}

interface LiveAnalysis {
    key: string;
    service: AnalyzerService;
    journal: InputJournal;
    temp: RealTempFile;
    output: StandardConsole;
    // Edits that the program in this process has not seen, because workers handled them.
    pending: Uri[];
    // Edits that the worker pool has not seen. Undefined if it has another configuration.
    pooled?: Uri[];
}

// Settings arrive from several config sources and the command line. Hash the resolved result, so editing an
// unrelated section of pyproject.toml keeps every verdict.
function describeConfig(service: AnalyzerService) {
    return JSON.stringify(service.getConfigOptions(), (_, value) => {
        if (Uri.is(value)) {
            return value.key;
        }
        if (value instanceof RegExp) {
            return String(value);
        }
        return value instanceof Map || value instanceof Set ? Array.from(value) : value;
    });
}

export class PersistentAnalysis {
    private _live?: LiveAnalysis;
    private _pool?: WorkerPool;
    private _ledger?: { key: string; ledger: CheckLedger };
    private _unsaved?: () => void;
    mode = 'cold';
    // This process has run the checker, so its bytecode is worth keeping.
    checkedInProcess = false;

    constructor(private readonly _directory: string, private readonly _analyzer: string) {}

    clear() {
        this._pool?.close();
        this._pool = undefined;
        this._disposeLive();
    }

    /** Stores new verdicts. The caller need not wait for it, because a lost ledger only costs time. */
    save() {
        this._unsaved?.();
        this._unsaved = undefined;
    }

    /** Reduces an idle analyzer to a few warm workers. */
    trim(workers: number) {
        this._pool?.trim(workers);
    }

    // Recreate configuration, interpreter discovery and source enumeration on
    // every request. Only retain expensive programs.
    async check(
        service: AnalyzerService,
        journal: InputJournal,
        real: FileSystem,
        temp: RealTempFile,
        output: StandardConsole,
        scheduler: Scheduler,
        interpreter: InterpreterAnswers,
        report: (diagnostics: readonly FileDiagnostics[], count: number) => number
    ): Promise<number> {
        const program = service.backgroundAnalysisProgram.program;
        const config = service.getConfigOptions();
        const tracked = program.getSourceFileInfoList().filter((f) => f.isTracked);
        const subjects = tracked.map((f) => ({
            file: f.uri.getFilePath(),
            context: contextDigest(program.getBaselinedErrors(f.uri)),
        }));
        const searchPaths = service.getImportResolver().getPythonSearchPaths();
        const key = digest(
            JSON.stringify([
                tracked.map((f) => f.uri.key),
                config.defaultPythonVersion,
                searchPaths.map((p) => p.key),
                journal.snapshot(),
            ])
        );
        // Surface lost workers even if discovery would otherwise discard the
        // old program and hide a crash behind an unrelated structural change.
        this._pool?.assertHealthy();

        // Replay into a separate journal so a cache miss cannot add obsolete
        // paths from an older snapshot to the new program.
        const checked = new InputJournal();
        checked.merge(journal.snapshot());
        const retained = this._live;
        let edits =
            retained?.key === key && journal.valid && retained.journal.valid
                ? changes(retained.journal.snapshot(), checked, real, temp)
                : undefined;
        if (edits?.some((uri) => !program.getSourceFileInfo(uri)?.isTracked)) {
            edits = undefined;
        }

        const store = new LedgerStore(this._directory, config.projectRoot.getFilePath());
        const { key: ledgerKey, ledger } = this._openLedger(store, service, searchPaths);
        const plan = journal.valid ? ledger.plan(subjects, checked, real, temp) : undefined;

        let diagnostics: readonly FileDiagnostics[];
        let active: LiveAnalysis | undefined;
        if (plan && !plan.missing.length) {
            // Edits stay unseen by the retained programs until something needs checking.
            this.mode = edits && !edits.length ? 'memory' : 'disk';
            diagnostics = plan.reused;
        } else {
            const selection = plan?.reused.length ? plan : undefined;
            if (retained && edits) {
                active = retained;
                edits.forEach((uri) => retained.journal.forget(uri.getFilePath()));
                retained.pending.push(...edits);
                retained.pooled?.push(...edits);
                this.mode = 'incremental';
            } else {
                this._disposeLive();
                active = this._live = { key, service, journal, temp, output, pending: [] };
                this.mode = !selection ? 'cold' : this._pool ? 'incremental' : 'partial';
            }
            const selected = selection?.missing ?? subjects;
            const result = await this._run(active, selected, subjects, selection, scheduler);
            diagnostics = [...(selection?.reused ?? []), ...result.diagnostics];
            const { journal: inputs } = active;
            if (edits?.some((uri) => !inputs.hasRead(uri.getFilePath()))) {
                // Nothing read an edited file again, so its current hash is unknown.
                inputs.valid = false;
            }
            if (journal.valid && inputs.valid) {
                const byFile = new Map(result.diagnostics.map((d) => [d.fileUri.getFilePath(), d]));
                ledger.record(
                    selected.map((subject) => ({
                        ...subject,
                        cost: result.costs.get(subject.file) ?? 0,
                        diagnostics: byFile.get(subject.file),
                    })),
                    result.modules,
                    inputs.snapshot()
                );
            }
            // The retained analyzer still logs to its original console.
            if (active.output.errorWasLogged) {
                output.errorWasLogged = true;
            }
        }
        const status = report(diagnostics, tracked.length);
        if (status > 1 || !journal.valid || (active && !active.journal.valid)) {
            this.clear();
            this._ledger = undefined;
        } else if (ledger.isDirty || getStartHints()?.stale) {
            this._unsaved = () => {
                if (ledger.isDirty) {
                    store.save(ledgerKey, ledger);
                }
                saveStartHints(ledger.outline(subjects.map((subject) => subject.file)), interpreter);
            };
        }
        if (this._live?.service !== service) {
            service.dispose();
            temp.dispose();
        }
        return status;
    }

    private async _run(
        active: LiveAnalysis,
        selected: readonly Subject[],
        subjects: readonly Subject[],
        selection: Plan | undefined,
        scheduler: Scheduler
    ): Promise<CheckReport> {
        let count = scheduler.workers(selection);
        if (selection && this._pool) {
            // Warm workers beat this process even for one file, and new workers unless there is a long backlog.
            const { size } = this._pool;
            count = selection.estimate > WARM_WORKER_BACKLOG_MS * size ? Math.max(size, count, 1) : size;
        }
        if (count) {
            if (!this._pool) {
                const wanted = new Set(selected.map((subject) => subject.file));
                this._pool = new WorkerPool(scheduler.setup(active.temp), count, (file) => wanted.has(file));
            } else {
                if (!active.pooled) {
                    this._pool.configure(scheduler.setup(active.temp));
                } else if (active.pooled.length) {
                    this._pool.invalidate(active.pooled);
                }
                this._pool.grow(count);
            }
            active.pooled = [];
            const indexes = new Map(subjects.map((subject, i) => [subject.file, i]));
            return this._pool.check(
                selected.map((subject) => indexes.get(subject.file)!),
                !!selection,
                active.journal
            );
        }

        takeSpareWorkers(0);
        this.checkedInProcess = true;
        const program = active.service.backgroundAnalysisProgram.program;
        // The journal already compared content hashes for these paths.
        program.markFilesDirty(active.pending, true);
        active.pending = [];
        const uris = selected.map((subject) => Uri.file(subject.file, active.temp));
        const result: CheckReport = { diagnostics: [], modules: [], costs: new Map() };
        for (const uri of uris) {
            program.analyzeFile(uri);
            result.diagnostics.push(...program.getDiagnostics(active.service.getConfigOptions(), false, uri));
            result.costs.set(uri.getFilePath(), program.getSourceFile(uri)?.getCheckTime() ?? 0);
        }
        result.modules = describeModules(program, uris);
        return result;
    }

    private _openLedger(store: LedgerStore, service: AnalyzerService, searchPaths: Uri[]) {
        const config = service.getConfigOptions();
        const key = digest(
            store.portable(
                JSON.stringify([
                    this._analyzer,
                    // Messages are localized.
                    ['LC_ALL', 'LC_MESSAGES', 'LANG', 'LANGUAGE'].map((name) => process.env[name]),
                    describeConfig(service),
                    searchPaths.map((p) => p.key),
                ])
            )
        );
        if (this._ledger?.key !== key) {
            const baseline = service.backgroundAnalysisProgram.program.getBaselineUri();
            const roots = [
                config.projectRoot,
                config.stubPath,
                config.typeshedPath,
                ...(config.defaultExtraPaths ?? []),
                ...config.executionEnvironments.flatMap((env) => [env.root, ...env.extraPaths]),
                ...searchPaths,
            ];
            const ledger = new CheckLedger(
                roots.flatMap((uri) => (uri ? [uri.getFilePath()] : [])),
                (file) => file === baseline.getFilePath() || /[\\/](pyproject\.toml|pyrightconfig\.json)$/.test(file)
            );
            store.load(key, ledger);
            this._ledger = { key, ledger };
        }
        return this._ledger;
    }

    private _disposeLive() {
        this._live?.service.dispose();
        this._live?.temp.dispose();
        this._live = undefined;
    }
}
