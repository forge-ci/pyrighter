/*
 * pyrighterThreads.ts
 *
 * Default multi-threaded CLI scheduling for pyrighter ("more right than pyright").
 * https://github.com/forge-ci/pyrighter
 *
 * Unlike upstream pyright/basedpyright (which defaults to 1 thread unless `--threads` is passed),
 * pyrighter defaults to parallel checking capped at DEFAULT_MAX_THREADS (8) on hosts with at least
 * MIN_DEFAULT_THREADS_CPUS (4) logical CPUs and at least MIN_DEFAULT_THREADS_FILES (4) tracked
 * files, except for small input sets where worker startup dominates. Measured on forge-ci/soldr#5559: 27.31s (1 thread) -> 12.59s (uncapped auto) -> 6.90s
 * (8 threads, 4.0x speedup). Explicit `--threads <N>` overrides (including `--threads 1` to force
 * single-threaded execution) are always respected.
 */

export const DEFAULT_MAX_THREADS = 8;
export const MIN_DEFAULT_THREADS_CPUS = 4;
export const MIN_DEFAULT_THREADS_FILES = 4;

export const THREADS_INCOMPATIBLE_ARGS = ['watch', 'stats', 'dependencies', 'verifytypes', 'createstub'] as const;

export interface ThreadSelection {
    threadCount: number;
    explicit: boolean;
}

export function resolveAutoThreadCount(cpuCount: number): number {
    if (cpuCount < MIN_DEFAULT_THREADS_CPUS) {
        return 1;
    }
    return Math.min(cpuCount, DEFAULT_MAX_THREADS);
}

export function resolveThreadCount(args: Record<string, unknown>, cpuCount: number): ThreadSelection {
    if ('threads' in args) {
        const raw = args['threads'];
        if (raw === null || raw === undefined) {
            return { threadCount: resolveAutoThreadCount(cpuCount), explicit: true };
        }
        return { threadCount: Number(raw), explicit: true };
    }

    for (const arg of THREADS_INCOMPATIBLE_ARGS) {
        if (args[arg] !== undefined) {
            return { threadCount: 1, explicit: false };
        }
    }

    return { threadCount: resolveAutoThreadCount(cpuCount), explicit: false };
}

export function shouldUseSingleThreaded(fileCount: number, maxThreadCount: number, explicit: boolean): boolean {
    if (fileCount === 0 || maxThreadCount <= 1) {
        return true;
    }
    const workerCount = Math.min(maxThreadCount, fileCount);
    if (workerCount <= 1) {
        return true;
    }
    if (!explicit && fileCount < MIN_DEFAULT_THREADS_FILES) {
        return true;
    }
    return false;
}

// Bound metadata probes even for huge trees. Stop as soon as there is enough
// source to justify starting workers. Missing metadata uses normal scheduling.
export function isSmallProject<T>(files: readonly T[], sizeOf: (file: T) => number): boolean {
    if (files.length > 128) {
        return false;
    }
    let bytes = 0;
    for (const file of files) {
        bytes += sizeOf(file);
        if (bytes >= 64 * 1024) {
            return false;
        }
    }
    return true;
}

// Estimates come from warmed-up workers, so a fresh worker takes several times this long. Smaller shares cost
// more in startup than they save.
export const MIN_WORKER_COST_MS = 400;

// Work per warm worker that justifies starting more of them.
export const WARM_WORKER_BACKLOG_MS = 2500;

export function resolveWorkerCount(estimatedMs: number, maxThreadCount: number): number {
    return Math.max(1, Math.min(maxThreadCount, Math.ceil(estimatedMs / MIN_WORKER_COST_MS)));
}
