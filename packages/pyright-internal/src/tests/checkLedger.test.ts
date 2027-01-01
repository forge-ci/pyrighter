/*
 * checkLedger.test.ts
 * Which verdicts survive which changes, and how much work a selection justifies.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { ImportResolver } from '../analyzer/importResolver';
import { Program } from '../analyzer/program';
import { CheckLedger, describeModules, LedgerStore, ModuleRecord } from '../checkLedger';
import { ConfigOptions } from '../common/configOptions';
import { NullConsole } from '../common/console';
import { FullAccessHost } from '../common/fullAccessHost';
import { createFromRealFileSystem, RealTempFile } from '../common/realFileSystem';
import { createServiceProvider } from '../common/serviceProviderExtensions';
import { Uri } from '../common/uri/uri';
import { InputJournal } from '../inputJournal';
import { MIN_WORKER_COST_MS, resolveWorkerCount } from '../pyrighterThreads';

class Fixture {
    readonly temp = new RealTempFile();
    // The analyzer takes every path from a Uri, which normalizes Windows drive letters.
    readonly root = Uri.file(
        fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-'))),
        this.temp
    ).getFilePath();
    readonly real = createFromRealFileSystem(this.temp);
    readonly cache = path.join(this.root, '.cache');

    constructor() {
        fs.mkdirSync(this.cache);
    }

    file(name: string) {
        return path.join(this.root, name);
    }

    write(name: string, text: string) {
        fs.writeFileSync(this.file(name), text);
    }

    ledger() {
        return new CheckLedger([this.root], () => false);
    }

    record(ledger: CheckLedger, graph: Record<string, string[]>, names: Record<string, string[]> = {}) {
        const journal = new InputJournal();
        const observed = journal.observe(this.real);
        observed.readdirEntriesSync(Uri.file(this.root, this.temp));
        const modules: ModuleRecord[] = Object.entries(graph).map(([file, imports]) => {
            observed.readFileSync(Uri.file(this.file(file), this.temp));
            return { file: this.file(file), imports: imports.map((i) => this.file(i)), names: names[file] ?? [] };
        });
        ledger.record(
            Object.keys(graph).map((file) => ({
                file: this.file(file),
                context: '',
                cost: 10,
                diagnostics: undefined,
            })),
            modules,
            journal.snapshot()
        );
    }

    missing(ledger: CheckLedger, files: string[], context = '') {
        const subjects = files.map((file) => ({ file: this.file(file), context }));
        const plan = ledger.plan(subjects, new InputJournal(), this.real, this.temp);
        return plan?.missing.map((subject) => path.basename(subject.file)).sort();
    }

    dispose() {
        this.temp.dispose();
        fs.rmSync(this.root, { recursive: true, force: true });
    }
}

describe('check ledger', () => {
    const files = ['a.py', 'b.py', 'c.py'];
    // a imports b. c is independent.
    const graph = { 'a.py': ['b.py'], 'b.py': [], 'c.py': [] };
    let fixture: Fixture;
    let ledger: CheckLedger;

    beforeEach(() => {
        fixture = new Fixture();
        files.forEach((file) => fixture.write(file, 'x = 1\n'));
        ledger = fixture.ledger();
        fixture.record(ledger, graph, { 'a.py': ['b', 'late'] });
    });

    afterEach(() => fixture.dispose());

    test('an edit costs the file and its importers', () => {
        expect(fixture.missing(ledger, files)).toEqual([]);
        fixture.write('b.py', 'x = 2\n');
        expect(fixture.missing(ledger, files)).toEqual(['a.py', 'b.py']);
    });

    test('a same-size edit with a restored mtime is detected', () => {
        const file = fixture.file('c.py');
        expect(fixture.missing(ledger, files)).toEqual([]);
        const { atime, mtime } = fs.statSync(file);
        fixture.write('c.py', 'x = 3\n');
        fs.utimesSync(file, atime, mtime);
        expect(fixture.missing(ledger, files)).toEqual(['c.py']);
    });

    test('reverting an edit finds the earlier verdict', () => {
        fixture.write('b.py', 'x = 2\n');
        fixture.missing(ledger, files);
        fixture.record(ledger, graph);
        fixture.write('b.py', 'x = 1\n');
        expect(fixture.missing(ledger, files)).toEqual([]);
    });

    test('a new module affects only files that import its name', () => {
        fixture.write('unrelated.py', '');
        expect(fixture.missing(ledger, files)).toEqual([]);
        fixture.write('late.py', '');
        expect(fixture.missing(ledger, files)).toEqual(['a.py']);
        // Removing it again must not revive a resolution from the older layout.
        fs.unlinkSync(fixture.file('late.py'));
        expect(fixture.missing(ledger, files)).toEqual(['a.py']);
    });

    test('changes that can affect any import discard the ledger', () => {
        fixture.write('__init__.py', '');
        expect(fixture.missing(ledger, files)).toBeUndefined();
    });

    test('bytecode and logs are irrelevant', () => {
        fs.mkdirSync(fixture.file('__pycache__'));
        fixture.write('build.log', '');
        expect(fixture.missing(ledger, files)).toEqual([]);
    });

    test('a different baseline context misses', () => {
        expect(fixture.missing(ledger, ['c.py'], 'other')).toEqual(['c.py']);
    });

    test('the outline lists costs and dependencies within the project', () => {
        const outline = ledger.outline(files.map((file) => fixture.file(file)));
        expect(outline).toEqual([
            [fixture.file('a.py'), 10, [1]],
            [fixture.file('b.py'), 10, []],
            [fixture.file('c.py'), 10, []],
        ]);
        expect(ledger.outline([fixture.file('new.py')])).toEqual([[fixture.file('new.py'), 0, []]]);
    });

    test('verdicts move to another checkout and damage is a miss', () => {
        const key = 'a'.repeat(64);
        new LedgerStore(fixture.cache, fixture.root).save(key, ledger);
        const clone = new Fixture();
        try {
            files.forEach((file) => clone.write(file, 'x = 1\n'));
            const restored = clone.ledger();
            new LedgerStore(fixture.cache, clone.root).load(key, restored);
            clone.write('c.py', 'x = 2\n');
            expect(clone.missing(restored, files)).toEqual(['c.py']);
        } finally {
            clone.dispose();
        }
        const entry = path.join(fixture.cache, key + '.ledger');
        fs.writeFileSync(entry, fs.readFileSync(entry, 'utf8').replace('verdicts', 'verdictz'));
        const damaged = fixture.ledger();
        new LedgerStore(fixture.cache, fixture.root).load(key, damaged);
        expect(fixture.missing(damaged, files)).toBeUndefined();
    });

    test('a memory purge keeps dependencies that were already used', () => {
        fixture.write('a.py', 'from b import x\ny: int = x\n');
        const provider = createServiceProvider(fixture.real, new NullConsole(), fixture.temp);
        const config = new ConfigOptions(Uri.file(fixture.root, fixture.temp));
        const program = new Program(
            new ImportResolver(provider, config, new FullAccessHost(provider)),
            config,
            provider
        );
        try {
            const uri = Uri.file(fixture.file('a.py'), fixture.temp);
            program.setTrackedFiles([uri]);
            program.analyzeFile(uri);
            const names = () => describeModules(program, [uri]).map((m) => m.file);
            const before = names();
            expect(before).toContain(fixture.file('b.py'));
            program.emptyCache();
            expect(names()).toEqual(before);
        } finally {
            program.dispose();
        }
    });
});

test('worker count follows the estimated work', () => {
    expect(resolveWorkerCount(0, 8)).toBe(1);
    expect(resolveWorkerCount(MIN_WORKER_COST_MS * 2, 8)).toBe(2);
    expect(resolveWorkerCount(MIN_WORKER_COST_MS * 100, 8)).toBe(8);
});
