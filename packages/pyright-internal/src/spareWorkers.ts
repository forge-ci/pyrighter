// Workers that packages/pyright/index.js forks before it loads this bundle, so they start while the parent plans.
import { ChildProcess } from 'child_process';

const host = globalThis as { pyrighterSpareWorkers?: ChildProcess[] };

export function configureSpareWorkers(setup: string) {
    host.pyrighterSpareWorkers?.forEach((worker) => {
        // A failed spare is replaced or reported when a pool claims it.
        worker.on('error', () => worker.kill());
        worker.send(setup);
    });
}

export function countSpareWorkers() {
    return host.pyrighterSpareWorkers?.filter((worker) => worker.connected).length ?? 0;
}

/** Claims up to `count` configured workers and stops the others. */
export function takeSpareWorkers(count: number): ChildProcess[] {
    const workers = (host.pyrighterSpareWorkers ?? []).filter((worker) => worker.connected);
    host.pyrighterSpareWorkers = undefined;
    workers.slice(count).forEach((worker) => worker.kill());
    return workers.slice(0, count);
}
