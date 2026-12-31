// Persistent CLI analysis: a live program for consecutive edits, backed by a ledger of per-file verdicts
// that survives the process.
import { AnalyzerService } from './analyzer/service';
import { CheckLedger, Checked, contextDigest, describeModules, LedgerStore, ModuleRecord, Plan } from './checkLedger';
import { StandardConsole } from './common/console';
import { FileDiagnostics } from './common/diagnosticSink';
import { FileSystem } from './common/fileSystem';
import { RealTempFile } from './common/realFileSystem';
import { Uri } from './common/uri/uri';
import { changes, digest, InputJournal } from './inputJournal';

/** What a program learned while checking. Costs are milliseconds by file path. */
export interface Inspection {
    modules: ModuleRecord[];
    costs: Map<string, number>;
}

export interface AnalysisPool {
    assertHealthy(): void;
    analyze(edits?: Uri[]): Promise<FileDiagnostics[]>;
    inspect(): Promise<Inspection>;
    close(): void;
}

/** Starts workers for the given files, or returns nothing if one process is faster. */
export type PoolFactory = (selection?: Pick<Plan, 'missing' | 'estimate'>) => AnalysisPool | undefined;

interface LiveAnalysis {
    pool?: AnalysisPool;
    key: string;
    service: AnalyzerService;
    journal: InputJournal;
    temp: RealTempFile;
    diagnostics: readonly FileDiagnostics[];
    output: StandardConsole;
    // The program only checked files without a verdict. The ledger must select files for the next check.
    partial: boolean;
}

export function inspectProgram(service: AnalyzerService, journal: InputJournal): Inspection {
    const program = service.backgroundAnalysisProgram.program;
    const costs = new Map<string, number>();
    for (const info of program.getSourceFileInfoList()) {
        const cost = info.sourceFile.getCheckTime();
        if (cost !== undefined) {
            costs.set(info.uri.getFilePath(), cost);
        }
    }
    return { modules: describeModules(program, (file) => journal.hasRead(file)), costs };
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
    private _ledger?: { key: string; ledger: CheckLedger };
    mode = 'cold';
    // This process has run the checker, so its bytecode is worth keeping.
    checkedInProcess = false;

    constructor(private readonly _directory: string, private readonly _analyzer: string) {}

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
        createPool: PoolFactory,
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
        const store = new LedgerStore(this._directory, config.projectRoot.getFilePath());
        const ledgerKey = digest(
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

        if (this._ledger?.key !== ledgerKey) {
            const baseline = config.baselineFile ?? program.getBaselineUri();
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
            store.load(ledgerKey, ledger);
            this._ledger = { key: ledgerKey, ledger };
        }
        const ledger = this._ledger.ledger;

        let diagnostics: readonly FileDiagnostics[];
        let fresh: { selected: typeof subjects; inspection: Inspection } | undefined;
        if (live && edits && !live.partial) {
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
                this._requireReads(live, edits);
                live.diagnostics = diagnostics;
                fresh = {
                    selected: subjects,
                    inspection: (await live.pool?.inspect()) ?? inspectProgram(live.service, live.journal),
                };
            }
        } else {
            const plan = journal.valid ? ledger.plan(subjects, checked, real, temp) : undefined;
            if (plan && !plan.missing.length) {
                this.mode = 'disk';
                // A partial program stays warm for the next edit.
                if (!live?.partial) {
                    this.clear();
                }
                diagnostics = plan.reused;
            } else {
                const selection = plan?.reused.length ? plan : undefined;
                this.mode = selection ? 'partial' : 'cold';
                if (live?.partial && edits && selection) {
                    edits.forEach((uri) => live.journal.forget(uri.getFilePath()));
                    live.service.backgroundAnalysisProgram.program.markFilesDirty(edits, true);
                } else {
                    this.clear();
                    this._live = { key, service, journal, temp, diagnostics: [], output, partial: !!selection };
                }
                const active = this._live!;
                const pool = createPool(selection);
                this.checkedInProcess ||= !pool;
                active.pool = pool;
                const retained = active.service.backgroundAnalysisProgram.program;
                if (pool) {
                    diagnostics = await pool.analyze();
                } else if (selection) {
                    diagnostics = selection.missing.flatMap(({ file }) => {
                        const uri = Uri.file(file, active.temp);
                        retained.analyzeFile(uri);
                        return retained.getDiagnostics(active.service.getConfigOptions(), false, uri);
                    });
                } else {
                    retained.analyze();
                    diagnostics = retained.getDiagnostics(active.service.getConfigOptions(), false);
                }
                fresh = {
                    selected: selection?.missing ?? subjects,
                    inspection: (await pool?.inspect()) ?? inspectProgram(active.service, active.journal),
                };
                if (selection) {
                    if (pool) {
                        pool.close();
                        active.pool = undefined;
                    }
                    diagnostics = [...selection.reused, ...diagnostics];
                }
                active.diagnostics = diagnostics;
            }
        }
        // The retained analyzer still logs to its original console.
        if (this._live?.output.errorWasLogged) {
            output.errorWasLogged = true;
        }
        const status = report(diagnostics, tracked.length);
        const active = this._live;
        if (status > 1 || !journal.valid || (active && !active.journal.valid)) {
            this.clear();
            this._ledger = undefined;
        } else {
            if (fresh && active) {
                const byFile = new Map(diagnostics.map((d) => [d.fileUri.getFilePath(), d]));
                const { modules, costs } = fresh.inspection;
                const results: Checked[] = fresh.selected.map((subject) => ({
                    ...subject,
                    cost: costs.get(subject.file) ?? 0,
                    diagnostics: byFile.get(subject.file),
                }));
                ledger.record(results, modules, active.journal.snapshot());
            }
            if (ledger.isDirty) {
                store.save(ledgerKey, ledger);
            }
        }
        if (active?.service !== service) {
            service.dispose();
            temp.dispose();
        }
        return status;
    }

    // An edited file that nothing read again leaves the journal without its current hash.
    private _requireReads(live: LiveAnalysis, edits: Uri[]) {
        if (edits.some((uri) => !live.journal.hasRead(uri.getFilePath()))) {
            live.journal.valid = false;
        }
    }
}
