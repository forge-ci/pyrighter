// CLI-only input journal. Replaying negative lookups and directory listings is
// essential: a new module can change resolution without changing an old file.
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { FileSystem, Stats } from './common/fileSystem';
import { RealTempFile } from './common/realFileSystem';
import { Uri } from './common/uri/uri';

export function digest(value: string | Buffer) {
    return createHash('sha256').update(value).digest('hex');
}

type Operation =
    | 'readFileSync'
    | 'existsSync'
    | 'statSync'
    | 'readdirEntriesSync'
    | 'readdirSync'
    | 'realpathSync'
    | 'realCasePath';
export type Input = [Operation, string, string];
const operations = new Set<Operation>([
    'readFileSync',
    'existsSync',
    'statSync',
    'readdirEntriesSync',
    'readdirSync',
    'realpathSync',
    'realCasePath',
]);

function kind(stat: Pick<Stats, 'isFile' | 'isDirectory' | 'isSymbolicLink'>) {
    return stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'link' : 'special';
}

function fingerprint(op: Operation, value: unknown): string {
    switch (op) {
        case 'readFileSync':
            return digest(value as string | Buffer);
        case 'statSync':
            return kind(value as Stats);
        case 'existsSync':
            return String(value);
        case 'realpathSync':
        case 'realCasePath':
            return (value as Uri).key;
        // Keep names so a structural change can be traced to the imports it affects.
        case 'readdirSync':
            return JSON.stringify((value as string[]).filter((name) => isRelevantEntry(name, true)).sort());
        case 'readdirEntriesSync':
            return JSON.stringify(
                (value as fs.Dirent[])
                    .filter((d) => isRelevantEntry(d.name, !d.isFile()))
                    .map((d) => (d.isFile() ? d.name : d.name + '/'))
                    .sort()
            );
    }
}

// Test runs and builds constantly create bytecode, logs and tool caches. None of them can satisfy an import.
// Tracked files and hidden search paths are enumerated again for every check.
export function isRelevantEntry(name: string, directory: boolean) {
    if (directory && name !== '__pycache__' && !name.startsWith('.')) {
        return true;
    }
    return (
        /\.(pyi?|pyd|so|dylib|dll|pth|egg|zip|jar|typed)$/i.test(name) ||
        /^(pyproject\.toml|pyrightconfig\.json)$/.test(name)
    );
}

function failure(error: unknown) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' || (error as NodeJS.ErrnoException)?.code === 'ENOTDIR'
        ? 'absent'
        : undefined;
}

interface KnownFile {
    signature: string;
    hash: string;
}

const knownFiles = new Map<string, KnownFile>();

// Reading and hashing every module dominates an unchanged check. Like zccache's two-layer fingerprint, trust the
// previous hash while size, timestamps and inode are the same. Any write also moves ctime, which programs
// cannot set back.
export function hashFile(file: string): string {
    const stat = fs.statSync(file, { bigint: true });
    const signature = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
    const known = knownFiles.get(file);
    if (known?.signature === signature) {
        return known.hash;
    }
    const hash = digest(fs.readFileSync(file));
    // A second write within the clock's resolution would leave the same timestamps.
    if (Date.now() - Number(stat.ctimeMs) > 2000) {
        knownFiles.set(file, { signature, hash });
    }
    return hash;
}

export function exportKnownFile(file: string, hash: string) {
    const known = knownFiles.get(file);
    return known?.hash === hash ? known.signature : undefined;
}

export function importKnownFile(file: string, hash: string, signature: string) {
    if (!knownFiles.has(file)) {
        knownFiles.set(file, { signature, hash });
    }
}

export class InputJournal {
    private readonly _inputs = new Map<string, Input>();
    valid = true;

    // Record below Pyright's virtual mappings to observe the actual backing
    // files. Hash the bytes returned to the analyzer, not a later re-read.
    observe(real: FileSystem): FileSystem {
        return new Proxy(real, {
            get: (target, key) => {
                const op = key as Operation;
                const method = Reflect.get(target, key);
                if (!operations.has(op)) {
                    if (['readFile', 'readFileText', 'createReadStream', 'writeFileSync'].includes(String(key))) {
                        return (...args: unknown[]) => {
                            this.valid = false;
                            return Reflect.apply(method, target, args);
                        };
                    }
                    return method;
                }
                return (uri: Uri, ...args: unknown[]) => {
                    const file = uri.getFilePath();
                    if (
                        !file ||
                        !path.isAbsolute(file) ||
                        /\.(zip|egg|jar)[\\/]/i.test(file) ||
                        (/\.(zip|egg|jar)$/i.test(file) && fs.existsSync(file))
                    ) {
                        this.valid = false;
                    }
                    let result: unknown;
                    try {
                        result = Reflect.apply(method, target, [uri, ...args]);
                    } catch (error) {
                        const missing = failure(error);
                        if (missing) {
                            this._record(op, file, missing);
                        } else {
                            this.valid = false;
                        }
                        throw error;
                    }
                    this._record(op, file, fingerprint(op, result));
                    return result;
                };
            },
        });
    }

    drain() {
        const entries = this.snapshot();
        this._inputs.clear();
        return this.valid ? entries : undefined;
    }

    merge(inputs: Input[] | undefined) {
        if (!inputs) {
            this.valid = false;
            return;
        }
        for (const entry of inputs) {
            this._record(...entry);
        }
    }

    snapshot(): Input[] {
        return Array.from(this._inputs.values());
    }

    // Discovery has already read some of these inputs this request. Reuse
    // those fingerprints across the live program and all disk candidates.
    replay(op: Operation, file: string, real: FileSystem, temp: RealTempFile) {
        const previous = this._inputs.get(op + ':' + file);
        if (previous) {
            return previous[2];
        }
        const uri = Uri.file(file, temp);
        let current: string | undefined;
        try {
            current = op === 'readFileSync' ? hashFile(file) : fingerprint(op, real[op](uri));
        } catch (error) {
            current = failure(error);
        }
        if (current !== undefined) {
            this._record(op, file, current);
        }
        return current;
    }

    // An edit will be read again during analysis. Never promote a pre-edit
    // digest to the new snapshot.
    hasRead(file: string) {
        return this._inputs.has('readFileSync:' + file);
    }

    forget(file: string) {
        this._inputs.delete('readFileSync:' + file);
    }

    private _record(op: Operation, file: string, hash: string) {
        const key = op + ':' + file;
        const prior = this._inputs.get(key);
        if (prior && prior[2] !== hash) {
            this.valid = false;
        }
        this._inputs.set(key, [op, file, hash]);
    }
}

export function changes(
    inputs: Input[],
    checked: InputJournal,
    real: FileSystem,
    temp: RealTempFile
): Uri[] | undefined {
    const edits: Uri[] = [];
    for (const [op, file, previous] of inputs) {
        if (!operations.has(op) || !path.isAbsolute(file)) {
            return undefined;
        }
        const current = checked.replay(op, file, real, temp);
        if (current === undefined) {
            return undefined;
        }
        if (current !== previous) {
            if (op !== 'readFileSync' || previous === 'absent' || current === 'absent' || !file.endsWith('.py')) {
                return undefined;
            }
            edits.push(Uri.file(file, temp));
        }
    }
    return edits;
}
