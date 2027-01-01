#!/usr/bin/env node
/* eslint-disable @typescript-eslint/ban-ts-comment */
// @ts-nocheck

// Stash the base directory into a global variable.
global.__rootDirectory = __dirname + '/dist/';

// Analyzer processes reuse bytecode from an earlier check, including functions V8 compiles lazily.
// `module.enableCompileCache` only stores what was compiled while the bundle loaded.
const codeCache =
    process.argv[2] === '--internal-pyrighter-server'
        ? process.argv[5]
        : process.argv[2] === 'worker' && process.send
        ? process.argv[4]
        : undefined;

// Finds the files that probably need checking. See packages/pyright-internal/src/startHints.ts.
function readStartHints(limit) {
    const fs = require('fs');
    const path = require('path');
    const key = require('crypto')
        .createHash('sha256')
        .update(JSON.stringify([process.cwd(), process.argv.slice(6)]))
        .digest('hex');
    const hints = {
        path: path.join(process.argv[3], `start-${key.slice(0, 16)}.hints`),
        interpreter: undefined,
        first: [],
        stale: true,
    };
    try {
        const { interpreter, files, folders } = JSON.parse(fs.readFileSync(hints.path, 'utf8'));
        const isChanged = ([file, mtimeMs, size]) => {
            const stat = fs.statSync(file, { throwIfNoEntry: false });
            return stat?.mtimeMs !== mtimeMs || stat.size !== size;
        };
        const changed = new Set(files.map((entry, i) => (isChanged(entry) ? i : -1)).filter((i) => i >= 0));
        hints.first = files
            .filter(
                ([file, , , , imports], i) =>
                    (changed.has(i) || imports.some((m) => changed.has(m))) && fs.existsSync(file)
            )
            .sort((a, b) => b[3] - a[3])
            .slice(0, limit)
            .map(([file, , , , imports]) => ({ file, imports: imports.map((m) => files[m][0]) }));
        hints.interpreter = interpreter;
        hints.stale = changed.size > 0 || folders.some(isChanged);
    } catch {
        // The first check writes them.
    }
    return hints;
}

if (codeCache && process.argv[2] !== 'worker') {
    // Loading the bundle takes as long as planning a check. Let a few workers do it in the meantime.
    // The first check uses or stops them.
    const { fork } = require('child_process');
    const flag = process.argv.findIndex((arg) => arg === '--threads' || arg.startsWith('--threads='));
    const requested = flag < 0 ? NaN : parseInt(process.argv[flag].split('=')[1] ?? process.argv[flag + 1]);
    const cpus = require('os').availableParallelism();
    let spare = Math.min(requested || 8, 4, Math.floor(cpus / 4));
    if (spare > 1) {
        const hints = (global.pyrighterStartHints = readStartHints(Math.min(requested || 8, Math.floor(cpus / 2))));
        // An unchanged project needs no workers. A new file or the first check can need some.
        spare = hints.first.length || (hints.stale ? spare : 0);
    }
    global.pyrighterSpareWorkers = Array.from({ length: spare }, (_, i) =>
        fork(__filename, ['worker', String(i), codeCache])
    );
}

if (codeCache) {
    const fs = require('fs');
    const vm = require('vm');
    const filename = require('path').join(__dirname, 'dist', 'pyright.js');
    const source = fs.readFileSync(filename, 'utf8');
    let cachedData;
    try {
        cachedData = fs.readFileSync(codeCache);
    } catch {
        // The first check writes it.
    }
    const script = new vm.Script(
        '(function (exports, require, module, __filename, __dirname) {' + source + '\n})',
        // V8 rejects data from another V8 version, set of flags or source.
        { filename, cachedData }
    );
    if (!cachedData || script.cachedDataRejected) {
        global.pyrighterSaveCodeCache = () => {
            global.pyrighterSaveCodeCache = undefined;
            const temporary = codeCache + '.' + process.pid + '.tmp';
            try {
                fs.writeFileSync(temporary, script.createCachedData(), { flag: 'wx', mode: 0o600 });
                fs.renameSync(temporary, codeCache);
            } catch {
                fs.rmSync(temporary, { force: true });
            }
        };
    }
    const bundle = { exports: {} };
    script.runInThisContext()(
        bundle.exports,
        require('module').createRequire(filename),
        bundle,
        filename,
        global.__rootDirectory
    );
} else {
    require('./dist/pyright');
}
