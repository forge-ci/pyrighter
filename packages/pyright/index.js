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

if (codeCache && process.argv[2] !== 'worker') {
    // Loading the bundle takes as long as planning a check. Let a few workers do it in the meantime.
    // The first check uses or stops them.
    const { fork } = require('child_process');
    const flag = process.argv.findIndex((arg) => arg === '--threads' || arg.startsWith('--threads='));
    const requested = flag < 0 ? NaN : parseInt(process.argv[flag].split('=')[1] ?? process.argv[flag + 1]);
    const spare = Math.min(requested || 8, 4, Math.floor(require('os').availableParallelism() / 4));
    global.__pyrighterSpareWorkers = Array.from({ length: spare > 1 ? spare : 0 }, (_, i) =>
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
        global.__pyrighterSaveCodeCache = () => {
            global.__pyrighterSaveCodeCache = undefined;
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
