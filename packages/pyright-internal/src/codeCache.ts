// Bytecode shared by analyzer processes. packages/pyright/index.js loads it before this bundle runs.
let codeCachePath = '';

export function setCodeCachePath(path: string) {
    codeCachePath = path;
}

export function getCodeCachePath() {
    return codeCachePath;
}

/** Stores the functions compiled so far. The loader only offers this while no usable cache exists. */
export function saveCodeCache() {
    (globalThis as { __pyrighterSaveCodeCache?: () => void }).__pyrighterSaveCodeCache?.();
}
