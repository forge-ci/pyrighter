// Parent side of multi-process checking. Workers outlive a check: each keeps its parsed modules and compiled
// code, and the ledger decides which files they check next.
import { ChildProcess, fork } from 'child_process';

import { ModuleRecord } from './checkLedger';
import { getCodeCachePath } from './codeCache';
import { CommandLineOptions } from './common/commandLineOptions';
import { FileDiagnostics } from './common/diagnosticSink';
import { TempFile } from './common/fileSystem';
import { Uri } from './common/uri/uri';
import { InputJournal } from './inputJournal';
import { takeSpareWorkers } from './spareWorkers';

export interface PoolSetup {
    options: CommandLineOptions;
    temp: TempFile;
    files: readonly string[];
}

/** What a check learned. Costs are milliseconds by file path. */
export interface CheckReport {
    diagnostics: FileDiagnostics[];
    modules: ModuleRecord[];
    costs: Map<string, number>;
}

export function workerSetup(options: CommandLineOptions, temp: TempFile, warm: boolean) {
    // The caller's environment selects the Python interpreter.
    return JSON.stringify({
        action: 'setOptions',
        data: options,
        folder: temp.tmpdir().getFilePath(),
        env: process.env,
        warm,
    });
}

export class WorkerPool {
    private _workers: ChildProcess[] = [];
    // Messages that bring a new worker to the state of the others.
    private _setup: string[] = [];

    constructor(setup: PoolSetup, count: number) {
        this._setup = this._describe(setup);
        this._workers = takeSpareWorkers(count);
        // Spares already have these options.
        this._workers.forEach((worker) => worker.send(this._setup[1]));
        this.grow(count);
    }

    get size() {
        return this._workers.length;
    }

    assertHealthy() {
        if (this._workers.some((worker) => !worker.connected)) {
            throw new Error('Analysis worker disconnected');
        }
    }

    grow(count: number) {
        try {
            while (this._workers.length < count) {
                const worker = fork(process.argv[1], ['worker', String(this._workers.length), getCodeCachePath()]);
                this._workers.push(worker);
                worker.on('error', () => worker.kill());
                this._setup.forEach((message) => worker.send(message));
            }
        } catch (error) {
            this.close();
            throw error;
        }
    }

    /** Starts over with another configuration or set of files. Compiled code survives. */
    configure(setup: PoolSetup) {
        this._setup = this._describe(setup);
        this._workers.forEach((worker) => this._setup.forEach((message) => worker.send(message)));
    }

    /** Drops results derived from the previous contents of these files. */
    invalidate(edits: readonly Uri[]) {
        const message = JSON.stringify({ action: 'invalidate', data: edits.map((uri) => uri.toString()) });
        this._workers.forEach((worker) => worker.send(message));
    }

    /**
     * Checks files by index.
     *
     * A whole project keeps adjacent modules on the same worker and lets idle workers steal small batches.
     * A short list arrives slowest first and is handed out one by one.
     */
    async check(selected: readonly number[], shortList: boolean, journal: InputJournal): Promise<CheckReport> {
        const workers = this._workers.slice(0, selected.length);
        const queues: number[][] = Array.from({ length: shortList ? 1 : workers.length }, () => []);
        selected.forEach((file, i) => queues[Math.floor((i * queues.length) / selected.length)].push(file));
        queues.forEach((queue) => queue.reverse());

        const report: CheckReport = { diagnostics: [], modules: [], costs: new Map() };
        await Promise.all(
            workers.map(async (worker, index) => {
                let busy = false;
                for (let i = 0; i < queues.length; i++) {
                    const queue = queues[(index + i) % queues.length];
                    while (queue.length) {
                        busy = true;
                        const count = shortList ? 1 : Math.min(16, Math.ceil(queue.length / workers.length));
                        const result = await this._request(worker, 'analyzeFiles', queue.splice(-count).reverse());
                        journal.merge(result.inputs);
                        report.diagnostics.push(...result.diagnostics.map(FileDiagnostics.fromJsonObj));
                    }
                }
                if (busy) {
                    const { modules, costs } = await this._request(worker, 'inspect', []);
                    report.modules.push(...modules);
                    costs.forEach(([file, cost]: [string, number]) => report.costs.set(file, cost));
                }
            })
        );
        return report;
    }

    trim(count: number) {
        this._workers.splice(count).forEach((worker) => worker.kill());
    }

    close() {
        this.trim(0);
    }

    private _describe({ options, temp, files }: PoolSetup) {
        return [workerSetup(options, temp, /* warm */ false), JSON.stringify({ action: 'track', files })];
    }

    private _request(worker: ChildProcess, action: string, data: number[]) {
        return new Promise<any>((resolve, reject) => {
            if (!worker.connected) {
                reject(new Error('Analysis worker disconnected'));
                return;
            }
            const cleanup = () => {
                worker.off('exit', failed);
                worker.off('error', failed);
                worker.off('message', received);
            };
            const failed = () => {
                cleanup();
                reject(new Error('Analysis worker failed'));
            };
            const received = (message: unknown) => {
                cleanup();
                try {
                    const result = JSON.parse(message as string);
                    if (result.action !== 'analysisResults') {
                        throw new Error('Invalid analysis worker response');
                    }
                    resolve(result.data);
                } catch (error) {
                    reject(error);
                }
            };
            worker.once('exit', failed);
            worker.once('error', failed);
            worker.once('message', received);
            worker.send(JSON.stringify({ action, data }));
        });
    }
}
