// Workers that packages/pyright/index.js forks before it loads this bundle, so they start while the parent plans.
import { ChildProcess } from 'child_process';

import { FirstFile } from './startHints';

const host = globalThis as { pyrighterSpareWorkers?: ChildProcess[] };
const firstFiles = new WeakMap<ChildProcess, string>();

/** Sends the options to the spares. Each one starts on its own file, if there is one. */
export function configureSpareWorkers(setup: (first: FirstFile | undefined) => string, first: readonly FirstFile[]) {
    host.pyrighterSpareWorkers?.forEach((worker, i) => {
        // A failed spare is replaced or reported when a pool claims it.
        worker.on('error', () => worker.kill());
        if (first[i]) {
            firstFiles.set(worker, first[i].file);
        }
        worker.send(setup(first[i]));
    });
}

export function countSpareWorkers() {
    return host.pyrighterSpareWorkers?.filter((worker) => worker.connected).length ?? 0;
}

/** Claims up to `count` configured workers and stops the others. Prefers those that started on a wanted file. */
export function takeSpareWorkers(count: number, isWanted: (file: string) => boolean = () => false): ChildProcess[] {
    const rank = (worker: ChildProcess) => (isWanted(firstFiles.get(worker) ?? '') ? 0 : 1);
    const workers = (host.pyrighterSpareWorkers ?? [])
        .filter((worker) => worker.connected)
        .sort((a, b) => rank(a) - rank(b));
    host.pyrighterSpareWorkers = undefined;
    workers.slice(count).forEach((worker) => worker.kill());
    return workers.slice(0, count);
}

/** The file that a worker started on. Only the first caller gets it. */
export function claimFirstFile(worker: ChildProcess) {
    const file = firstFiles.get(worker);
    firstFiles.delete(worker);
    return file;
}
