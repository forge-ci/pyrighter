/*
 * checkLedger.ts
 *
 * Per-file verdicts that outlive the analyzer process.
 *
 * A verdict is the diagnostics of one file together with the exact version of every module in its import
 * closure. It stays valid while none of those versions changed and no created or removed file can change
 * how one of their imports resolves. An edit therefore costs the edited files and their importers instead
 * of the whole project, in a new process and in another checkout of the same project.
 *
 * zccache's `fp` primitive answers "did anything in this set change?", so a single edit discards the whole
 * result. This is the per-file, dependency-aware equivalent.
 */

import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { wildcardName } from './analyzer/importNames';
import { Program } from './analyzer/program';
import { SourceFileInfo } from './analyzer/sourceFileInfo';
import { FileDiagnostics } from './common/diagnosticSink';
import { FileSystem } from './common/fileSystem';
import { RealTempFile } from './common/realFileSystem';
import { Uri } from './common/uri/uri';
import { OutlineEntry } from './startHints';
import { digest, exportKnownFile, importKnownFile, Input, InputJournal, isRelevantEntry } from './inputJournal';

const maxEntryBytes = 32 * 1024 * 1024;
const maxStoreBytes = 256 * 1024 * 1024;
// Reverting an edit or switching branches finds an earlier verdict.
const maxVersions = 4;

/** What one module read from disk and which names it asked the import resolver for. */
export interface ModuleRecord {
    file: string;
    imports: string[];
    names: readonly string[];
}

/** Lists the modules that the given files can depend on, limited to those whose contents were read. */
export function describeModules(program: Program, files: Iterable<Uri>): ModuleRecord[] {
    const modules: ModuleRecord[] = [];
    const seen = new Set<SourceFileInfo>();
    const pending: SourceFileInfo[] = [];
    const visit = (info: SourceFileInfo | undefined) => {
        if (info && !seen.has(info)) {
            seen.add(info);
            pending.push(info);
        }
    };
    for (const file of files) {
        visit(program.getSourceFileInfo(file));
    }
    for (let info = pending.pop(); info; info = pending.pop()) {
        // An import that no check had to read cannot have influenced a result. Do not ask for the parse tree:
        // the program discards trees that it already used when memory runs low.
        const names = info.sourceFile.getImportNames();
        if (!names) {
            continue;
        }
        const imports = [...info.imports];
        for (const implicit of [info.builtinsImport, info.chainedSourceFile]) {
            if (implicit) {
                imports.push(implicit);
            }
        }
        imports.forEach(visit);
        modules.push({
            file: info.uri.getFilePath(),
            imports: Array.from(new Set(imports.map((i) => i.uri.getFilePath()))),
            names,
        });
    }
    return modules;
}

/** A file to check and the digest of anything else, such as its baseline, that shapes its verdict. */
export interface Subject {
    file: string;
    context: string;
}

export interface Checked extends Subject {
    cost: number;
    diagnostics: FileDiagnostics | undefined;
}

interface Version {
    file: string;
    hash: string;
    names: readonly string[];
}

interface Verdict {
    context: string;
    // Bit i is set when the verdict depends on version i.
    closure: Uint8Array;
    cost: number;
    diagnostics: unknown;
}

export interface Plan {
    reused: FileDiagnostics[];
    // Slowest first.
    missing: Subject[];
    // Milliseconds the missing files took last time. Unknown files count as an average file.
    estimate: number;
}

function intersects(a: Uint8Array, b: Uint8Array) {
    const length = Math.min(a.length, b.length);
    for (let i = 0; i < length; i++) {
        if (a[i] & b[i]) {
            return true;
        }
    }
    return false;
}

function stem(name: string) {
    return name
        .replace(/\/$/, '')
        .split('.')[0]
        .replace(/-stubs$/, '');
}

export class CheckLedger {
    private _inputs = new Map<string, Input>();
    private _versions: Version[] = [];
    private _verdicts = new Map<string, Verdict[]>();
    private _dirty = false;

    // Roots are search paths whose own appearance changes resolution for every module.
    // Exempt files are covered by the ledger key or by a subject's context.
    constructor(private readonly _roots: readonly string[], private readonly _exempt: (file: string) => boolean) {}

    get isDirty() {
        return this._dirty;
    }

    /** Selects reusable verdicts, or nothing if the change can affect every file. */
    plan(subjects: readonly Subject[], checked: InputJournal, real: FileSystem, temp: RealTempFile): Plan | undefined {
        if (!this._verdicts.size) {
            return undefined;
        }
        const names = new Set<string>();
        const hashes = new Map<string, string>();
        const current = new Map<string, Input>();
        for (const [key, [op, file, previous]] of this._inputs) {
            if (this._exempt(file)) {
                continue;
            }
            const now = checked.replay(op, file, real, temp);
            if (now === undefined) {
                return undefined;
            }
            current.set(key, [op, file, now]);
            if (op === 'readFileSync') {
                hashes.set(file, now);
            }
            if (now !== previous && !this._collectChange([op, file, previous], now, names)) {
                return undefined;
            }
        }
        if (names.size) {
            this._forgetNames(names);
        }
        this._inputs = current;

        const stale = new Uint8Array((this._versions.length + 7) >> 3);
        this._versions.forEach((version, i) => {
            if (hashes.get(version.file) !== version.hash) {
                stale[i >> 3] |= 1 << (i & 7);
            }
        });
        const reused: FileDiagnostics[] = [];
        const missing: { subject: Subject; cost: number | undefined }[] = [];
        const costs: number[] = [];
        for (const subject of subjects) {
            const verdicts = this._verdicts.get(subject.file) ?? [];
            const match = verdicts.find((v) => v.context === subject.context && !intersects(v.closure, stale));
            if (match) {
                costs.push(match.cost);
                if (match.diagnostics) {
                    reused.push(FileDiagnostics.fromJsonObj(match.diagnostics));
                }
                continue;
            }
            missing.push({ subject, cost: verdicts[0]?.cost });
        }
        const average = costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : 100;
        const slowest = missing.map((m) => ({ ...m, cost: m.cost ?? average })).sort((a, b) => b.cost - a.cost);
        return {
            reused,
            missing: slowest.map((m) => m.subject),
            estimate: slowest.reduce((sum, m) => sum + m.cost, 0),
        };
    }

    /** Adds fresh verdicts. The journal and modules must describe the programs that produced them. */
    record(results: readonly Checked[], modules: Iterable<ModuleRecord>, inputs: readonly Input[]) {
        const hashes = new Map<string, string>();
        for (const input of inputs) {
            this._inputs.set(input[0] + ':' + input[1], input);
            if (input[0] === 'readFileSync') {
                hashes.set(input[1], input[2]);
            }
        }
        const known = new Map(this._versions.map((v, i) => [v.file + '\0' + v.hash, i]));
        const graph = new Map<string, { index: number; imports: string[] }>();
        for (const { file, imports, names } of modules) {
            const hash = hashes.get(file);
            if (hash === undefined || hash === 'absent') {
                continue;
            }
            let index = known.get(file + '\0' + hash);
            if (index === undefined) {
                index = this._versions.push({ file, hash, names }) - 1;
                known.set(file + '\0' + hash, index);
            }
            graph.set(file, { index, imports });
        }
        for (const { file, context, cost, diagnostics } of results) {
            if (!graph.has(file)) {
                continue;
            }
            const closure = new Uint8Array((this._versions.length + 7) >> 3);
            const pending = [file];
            for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
                const node = graph.get(next);
                if (node && !(closure[node.index >> 3] & (1 << (node.index & 7)))) {
                    closure[node.index >> 3] |= 1 << (node.index & 7);
                    pending.push(...node.imports);
                }
            }
            const same = Buffer.from(closure);
            const others = (this._verdicts.get(file) ?? []).filter(
                (v) => v.context !== context || !equalClosures(same, v.closure)
            );
            this._verdicts.set(file, [
                {
                    context,
                    closure,
                    cost: Math.round(cost),
                    diagnostics: diagnostics && FileDiagnostics.toJsonObj(diagnostics),
                },
                ...others.slice(0, maxVersions - 1),
            ]);
            this._dirty = true;
        }
    }

    /** Summarizes the latest verdicts of these files for the next process. */
    outline(files: readonly string[]): OutlineEntry[] {
        const indexes = new Map(files.map((file, i) => [file, i]));
        const modules = this._versions.map((version) => indexes.get(version.file));
        return files.map((file, self) => {
            const latest = this._verdicts.get(file)?.[0];
            const imports = new Set<number>();
            modules.forEach((module, i) => {
                if (module !== undefined && module !== self && (latest?.closure[i >> 3] ?? 0) & (1 << (i & 7))) {
                    imports.add(module);
                }
            });
            return [file, latest?.cost ?? 0, Array.from(imports)];
        });
    }

    serialize(): string {
        this._dirty = false;
        // Drop module versions that no remaining verdict uses.
        const used = new Uint8Array((this._versions.length + 7) >> 3);
        this._verdicts.forEach((list) => list.forEach((v) => v.closure.forEach((bits, i) => (used[i] |= bits))));
        const target = new Map<number, number>();
        const versions = this._versions.filter((_, i) => {
            const keep = used[i >> 3] & (1 << (i & 7));
            if (keep) {
                target.set(i, target.size);
            }
            return keep;
        });
        const strings = new Map<string, number>();
        const intern = (text: string) => {
            let index = strings.get(text);
            if (index === undefined) {
                strings.set(text, (index = strings.size));
            }
            return index;
        };
        const pack = (closure: Uint8Array) => {
            const bits = Buffer.alloc((versions.length + 7) >> 3);
            target.forEach((to, from) => {
                if (closure[from >> 3] & (1 << (from & 7))) {
                    bits[to >> 3] |= 1 << (to & 7);
                }
            });
            return bits.toString('base64');
        };
        const body = {
            inputs: Array.from(this._inputs.values()).map(([op, file, hash]) => {
                const signature = op === 'readFileSync' ? exportKnownFile(file, hash) : undefined;
                return [intern(op), intern(file), hash, ...(signature ? [signature] : [])];
            }),
            versions: versions.map((v) => [intern(v.file), v.hash, v.names.map(intern)]),
            verdicts: Array.from(this._verdicts).map(([file, list]) => [
                intern(file),
                list.map((v) => [v.context, pack(v.closure), v.cost, v.diagnostics ?? null]),
            ]),
        };
        return JSON.stringify({ strings: Array.from(strings.keys()), ...body });
    }

    load(text: string) {
        const { strings, inputs, versions, verdicts } = JSON.parse(text);
        for (const [op, file, hash, signature] of inputs) {
            if (signature) {
                importKnownFile(strings[file], hash, signature);
            }
            this._inputs.set(strings[op] + ':' + strings[file], [strings[op] as Input[0], strings[file], hash]);
        }
        this._versions = versions.map(([file, hash, names]: [number, string, number[]]) => ({
            file: strings[file],
            hash,
            names: names.map((n) => strings[n]),
        }));
        for (const [file, list] of verdicts) {
            this._verdicts.set(
                strings[file],
                list.map(([context, closure, cost, diagnostics]: [string, string, number, unknown]) => ({
                    context,
                    closure: Buffer.from(closure, 'base64'),
                    cost,
                    diagnostics,
                }))
            );
        }
    }

    // Translate a changed filesystem answer to the import names it can affect.
    private _collectChange([op, file, previous]: Input, now: string, names: Set<string>): boolean {
        const parent = path.dirname(file);
        const add = (directory: string, entry: string) => {
            const name = stem(entry);
            const full = path.join(directory, entry);
            if (
                name === '__init__' ||
                name === '__builtins__' ||
                /^py\.typed$|\.pth$|\.(egg|zip|jar)$/i.test(entry) ||
                this._roots.some((root) => root === full || root.startsWith(full + path.sep))
            ) {
                return false;
            }
            names.add(name).add(wildcardName(directory));
            return true;
        };
        if (op === 'readFileSync') {
            if (previous === 'absent' || now === 'absent') {
                return add(parent, path.basename(file));
            }
            // Other files read during a check, such as py.typed, can affect any import.
            return /\.pyi?$/.test(file);
        }
        if (op === 'readdirEntriesSync' || op === 'readdirSync') {
            const list = (text: string): string[] => (text === 'absent' ? [] : JSON.parse(text));
            const before = new Set(list(previous));
            const after = new Set(list(now));
            const changed = [...before].filter((e) => !after.has(e)).concat([...after].filter((e) => !before.has(e)));
            return changed.every((entry) => add(file, entry.replace(/\/$/, '')));
        }
        return !isRelevantEntry(path.basename(file), true) || add(parent, path.basename(file));
    }

    // Reverted edits must not resurrect resolutions from an older directory layout.
    private _forgetNames(names: Set<string>) {
        const affected = new Uint8Array((this._versions.length + 7) >> 3);
        this._versions.forEach((version, i) => {
            if (version.names.some((name) => names.has(name))) {
                affected[i >> 3] |= 1 << (i & 7);
            }
        });
        this._verdicts.forEach((list, file) => {
            const kept = list.filter((v) => !intersects(v.closure, affected));
            if (kept.length !== list.length) {
                this._verdicts.set(file, kept);
            }
        });
        this._dirty = true;
    }
}

function equalClosures(a: Uint8Array, b: Uint8Array) {
    // The version table only grows, so an older closure can be shorter.
    const [long, short] = a.length >= b.length ? [a, b] : [b, a];
    return long.every((bits, i) => bits === (short[i] ?? 0));
}

/** Bounded directory of ledgers. Every failure is a cache miss. */
export class LedgerStore {
    constructor(private readonly _directory: string, private readonly _root: string) {}

    /** Hides the checkout location so clones of a project share verdicts. */
    portable(text: string) {
        return this._replace(text, this._root, '<root>');
    }

    load(key: string, ledger: CheckLedger) {
        try {
            const file = this._file(key);
            const stat = fs.lstatSync(file);
            if (!stat.isFile() || stat.size > maxEntryBytes) {
                return;
            }
            const text = fs.readFileSync(file, 'utf8');
            const body = text.slice(65);
            if (text.slice(0, 64) === digest(body)) {
                ledger.load(this._replace(body, '<root>', this._root));
            }
        } catch {
            // Concurrent eviction, malformed data, and unavailable storage are misses.
        }
    }

    save(key: string, ledger: CheckLedger) {
        const temporary = path.join(this._directory, randomUUID() + '.tmp');
        try {
            const body = this.portable(ledger.serialize());
            if (Buffer.byteLength(body) > maxEntryBytes) {
                return;
            }
            fs.writeFileSync(temporary, digest(body) + '\n' + body, { flag: 'wx', mode: 0o600 });
            fs.renameSync(temporary, this._file(key));
            this._evict();
        } catch {
            // Cache failures must not affect the result of a check.
            try {
                fs.unlinkSync(temporary);
            } catch {
                /* Nothing to clean up. */
            }
        }
    }

    private _file(key: string) {
        return path.join(this._directory, key + '.ledger');
    }

    private _replace(text: string, from: string, to: string) {
        const escape = (value: string) => JSON.stringify(value).slice(1, -1);
        const pattern = escape(from).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        // A sibling such as /src/app2 must not match /src/app.
        return text.replace(new RegExp(pattern + '(?=[/\\\\"])', 'g'), () => escape(to));
    }

    private _evict() {
        let total = 0;
        fs.readdirSync(this._directory)
            // Includes start hints, bytecode of other analyzer builds and the JSON snapshots of earlier releases.
            .filter((name) =>
                /^([a-f0-9]{64}(\.ledger|-[a-f0-9]{64}\.json)|code-.*\.(bin|tmp)|start-.*\.(hints|tmp))$/.test(name)
            )
            .map((name) => ({
                file: path.join(this._directory, name),
                stat: fs.statSync(path.join(this._directory, name)),
            }))
            .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
            .forEach(({ file, stat }) => {
                if ((total += stat.size) > maxStoreBytes) {
                    fs.unlinkSync(file);
                }
            });
    }
}

export function contextDigest(value: unknown) {
    return createHash('sha256')
        .update(JSON.stringify(value) ?? '')
        .digest('base64')
        .slice(0, 22);
}
