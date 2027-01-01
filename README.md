# pyrighter: _more right than pyright_

<!-- --8<-- [start:header] -->

[![pypi](https://img.shields.io/pypi/v/pyrighter?logo=pypi&color=3775A9)](https://pypi.org/project/pyrighter/)

**More right than pyright.** pyrighter is a stricter fork of [basedpyright](https://github.com/DetachHead/basedpyright)
(itself a fork of [pyright](https://github.com/microsoft/pyright)) built so coding agents write better Python.
Every pyrighter rule comes from a real mistake we watched an agent make, and its docs cite one.

pyrighter is **not affiliated with Microsoft pyright or basedpyright**.

<!-- --8<-- [end:header] -->

```sh
uvx pyrighter --version
# pyrighter 0.4.0 (basedpyright 1.40.3) - more right than pyright
uvx pyrighter src/
```

## Opt-out-only by default

pyrighter adds a `"pyrighter"` type-checking mode and makes it the default. Stock `pyrighter` enforces all
anti-hazard rules below as `error` **opt-out-only across every config source** — zero-config,
`[tool.pyrighter]`, `[tool.basedpyright]`, `[tool.pyright]`, and `pyrightconfig.json` — regardless of whether
`typeCheckingMode` is `basic`, `standard`, `strict`, `recommended`, `all`, or `pyrighter`:

-   Set `pyrighterRules = "none"` (or `"warning"`) to disable/downgrade all anti-hazard rules at once.
-   Set any individual rule (e.g. `reportDictRecord = "none"`) to opt out per rule.
-   Set `typeCheckingMode = "off"` to disable all checking.
-   **Runtime & import hazard rules** (`reportKeyboardInterruptHandling`, `reportSysPathMutation`,
    `reportSubprocessEncoding`, `reportOsSystemCall`, `reportSpaceJoinCliArgs`, `reportTestImportlibReload`,
    `reportFileTooLong`, `reportDynamicAttributeAccess`, and the four ty-parity rules below) run on **both production code and test files** even when `checkTests = false`.
-   **Domain-modeling rules** (`reportDictRecord`, `reportStringlyTyped*`, etc.) skip test files by default unless
    `checkTests = true`.

### Anti-hazard rules (default `error`, opt-out-only)

| Rule                                    | Scope               | Flags                                                                                                                                                                                                                                                                                       | Fix                                                                                                    |
| --------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `reportKeyboardInterruptHandling`       | prod + tests        | `except KeyboardInterrupt:` / `except BaseException:` / bare `except:` swallowing Ctrl-C, or misplaced `handle_keyboard_interrupt()` / `notify_main_thread()` calls outside a KBI handler (`KBI003`)                                                                                        | `raise`, `_thread.interrupt_main()`, or delegate to a recognized interrupt handler                     |
| `reportSysPathMutation`                 | prod + tests        | `sys.path.{insert,append,extend,remove,pop,clear}(...)`, `sys.path[...] =`, `sys.path +=`, `sys.path =`, `site.addsitedir(...)`, `os.environ["PYTHONPATH"]` writes                                                                                                                          | Make it a real package; run with `uv run` / `uvx`                                                      |
| `reportSubprocessEncoding`              | prod + tests        | `subprocess.{run,Popen,check_output,check_call,call}` in text mode (`text=True` / `universal_newlines=True` / `errors=`) or `RunningProcess` text capture without explicit `encoding=`                                                                                                      | Pass `encoding="utf-8"` (with `errors="replace"` if appropriate)                                       |
| `reportOsSystemCall`                    | prod + tests        | `os.system(...)` and `os.popen(...)`                                                                                                                                                                                                                                                        | Use `subprocess.run([...], ...)` or `RunningProcess`                                                   |
| `reportSpaceJoinCliArgs`                | prod + tests        | `" ".join(args)` / `' '.join(cmd)` on CLI argument/flag sequences                                                                                                                                                                                                                           | Use `shlex.join(args)` for display or iterate the sequence                                             |
| `reportTestImportlibReload`             | tests only          | `importlib.reload(...)` inside test files (breaks class & `Enum` identity)                                                                                                                                                                                                                  | Pass the changed dependency in as a typed parameter                                                    |
| `reportFileTooLong`                     | prod + tests        | Python files exceeding `fileMaxLinesWarn` (default `1500`, warning) or `fileMaxLinesError` (default `2000`, error) lines                                                                                                                                                                    | Split into smaller, focused modules                                                                    |
| `reportDictRecord`                      | prod (`checkTests`) | Bare/untyped/heterogeneous/nested dicts, wire-bag types outside edges, dict literals with mixed values, `dict(k=v, ...)`                                                                                                                                                                    | Frozen `@dataclass` or concrete `TypedDict`                                                            |
| `reportTupleRecord`                     | prod (`checkTests`) | Fixed-length positional tuples (`tuple[int, str, float]`, `list[tuple[str, str]]`) and unpacking record tuples                                                                                                                                                                              | Frozen `@dataclass` (`tuple[X, ...]` sequences are fine)                                               |
| `reportStringlyTyped`                   | prod (`checkTests`) | First-party `str` compared against closed-set tag literals (`==`, `!=`, `in`, `match`/`case`)                                                                                                                                                                                               | Plain `enum.Enum` parsed at the edge                                                                   |
| `reportStringlyTypedField`              | prod (`checkTests`) | Closed-set `str` fields (`mode`, `kind`, `state`, `status`, ...) on dataclasses / `NamedTuple`                                                                                                                                                                                              | Plain `enum.Enum` (or `NewType` / `FreeText`)                                                          |
| `reportEnumValueLeakage`                | prod (`checkTests`) | First-party `Enum.value` / `.name` reads outside edge functions                                                                                                                                                                                                                             | Pass the enum member; serialize only at edges                                                          |
| `reportStringLiteralUnion`              | prod (`checkTests`) | Multi-member `Literal["a", "b", ...]` closed sets outside edges                                                                                                                                                                                                                             | Plain `enum.Enum`                                                                                      |
| `reportStrEnum`                         | prod (`checkTests`) | `StrEnum` / `(str, Enum)` subclasses and string comparisons                                                                                                                                                                                                                                 | Plain `enum.Enum`                                                                                      |
| `reportUntypedDictAccess`               | prod (`checkTests`) | String-keyed `[]`, `.get()`, `.pop()`, `.setdefault()`, `in`, `.update()` on untyped dicts outside edges                                                                                                                                                                                    | Parse into a frozen `@dataclass` / `TypedDict` at the edge                                             |
| `reportArgparseNamespace`               | prod (`checkTests`) | Raw `argparse.Namespace` in application code, including `parse_known_args()` results                                                                                                                                                                                                        | Validate fields in a typed parser and return a dataclass or NamedTuple                                 |
| `reportDataclassErasure`                | prod (`checkTests`) | `dataclasses.asdict()` erasing typed dataclasses into `dict[str, Any]`                                                                                                                                                                                                                      | Explicit `to_wire()` returning a `TypedDict`                                                           |
| `reportUntypedDeserializer`             | prod (`checkTests`) | `json.loads` / `yaml.safe_load` / `tomllib.loads` outside typed parse edges (`parse_*` / `# pyrighter: edge`)                                                                                                                                                                               | Parse eagerly inside a typed edge function                                                             |
| `reportEdgeBagReturn`                   | prod (`checkTests`) | Parse edges and serializers returning untyped dict/JSON/`object` bags                                                                                                                                                                                                                       | Return a frozen `@dataclass`, `Enum`, or concrete `TypedDict`                                          |
| `reportTypeIgnoreComment`               | all files           | `# type: ignore` comments                                                                                                                                                                                                                                                                   | Fix the error or use rule-specific `# pyright: ignore[ruleName]`                                       |
| `reportPlatformSpecificMember`          | prod + tests        | Members that the current platform lacks (`ctypes.windll`, `msvcrt.locking` on Linux) without a `sys.platform`, `os.name` or `hasattr` guard, when `pythonPlatform` is `All`                                                                                                                 | Guard the access, or set `pythonPlatform`                                                              |
| `reportModuleAttributeReassignment`     | prod + tests        | `module.function = replacement` and `module.Class = Other`, including re-exported names                                                                                                                                                                                                     | Pass the replacement in as a typed parameter                                                           |
| `reportUninitializedAugmentedAttribute` | prod + tests        | `self.count += 1` when no class in the hierarchy declares or initializes `count`                                                                                                                                                                                                            | Declare or initialize the attribute                                                                    |
| `reportReadOnlyOverride`                | prod + tests        | A method or frozen dataclass field that overrides a writable annotated attribute of a base class                                                                                                                                                                                            | Declare the base member as a method or property                                                        |
| `reportDynamicAttributeAccess`          | prod + tests        | `getattr`, `setattr`, `delattr`, `hasattr`, `operator.attrgetter`, `object.__setattr__` and its siblings, `monkeypatch.setattr` / `delattr`, `mock.patch` / `patch.object` / `patch.multiple`, under any alias; entries of `obj.__dict__` and `vars(obj)` by name; `inspect.getattr_static` | A declared field or `Protocol`, an enum `match`, a `sys.platform` check, or a typed parameter in tests |

`reportPlatformSpecificMember`, `reportModuleAttributeReassignment`, `reportUninitializedAugmentedAttribute` and
`reportReadOnlyOverride` cover errors that [ty](https://github.com/astral-sh/ty) reports and pyright does not.

### Attributes reached through a string

`getattr(obj, "name", default)` and `setattr(obj, "name", value)` hide a field from the type checker. A renamed
field still runs, and a default turns the mistake into a quiet fallback. Patching in tests is the same hazard.
`reportDynamicAttributeAccess` reports every reference to these functions, called or not, so `read = getattr` is
reported where the alias is made. When the type of the object declares the field, the message says what to write:
`` use `run.name`  ``.

Functions are recognized by declaration and methods by the type of their object. pytest passes fixtures by name, so
many tests leave `monkeypatch` without an annotation. `setattr` and `delattr` are therefore also reported as methods
of an object whose type is unknown, and `patch` as a method of an unknown object named `mocker` (or `class_mocker`,
`module_mocker`, `package_mocker`, `session_mocker`).

The ways round these functions count too:

-   `obj.__dict__` and `vars(obj)` when an entry is read, written, deleted or tested with `in`, or through `get`,
    `pop`, `setdefault` and `update`. This includes one variable that holds nothing else: `fields = vars(obj)`
    followed by `fields["name"]`. Passing all attributes on, as in `json.dumps(vars(obj))` or `**vars(obj)`, is fine.
-   `obj.__setattr__("name", value)`, `__delattr__` and `__getattribute__`. A class that overrides one of them may
    call `super()`.
-   `inspect.getattr_static`.

Not reported: `Mock` objects, `patch.dict`, `setitem`, `setenv`, `delenv`, and a class that defines `__getattr__` or
`__setattr__`. Not detected: `obj.__dict__` or `vars(obj)` changed by a function that receives it, such as
`monkeypatch.setitem(module.__dict__, "name", value)`, or kept in an attribute or returned by a function.

Run `pyrighter --writebaseline` to freeze existing uses and report only new ones.

### Opt-in rules (default `none`)

| Rule                                        | Flags                                                                                                                                                                                                  |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `reportBroadExceptWithoutKeyboardInterrupt` | `except Exception:` without a sibling `except KeyboardInterrupt:` handler (FastLED `KBI001` parity for threaded repos; pair with `requireInterruptMainOnKeyboardInterrupt = true` for `KBI002` parity) |
| `reportPyrightIgnoreComment`                | Bans `# pyright: ignore` comments entirely                                                                                                                                                             |
| `reportUntypedObjectSignature`              | Bans bare `object` in non-edge function signatures                                                                                                                                                     |

### Validate command-line arguments once

`argparse.Namespace` accepts arbitrary attribute names. A typo like `args.shah` can survive type checking.
Keep it inside a `parse_*` function, a `from_namespace` converter, or a function marked `# pyrighter: edge`.
Annotate the return with a dataclass, NamedTuple, or union of these records, including one record per subcommand.

```python
from argparse import ArgumentParser
from dataclasses import dataclass
from typing import cast


@dataclass(frozen=True)
class Args:
    sha: str


def parse_args() -> Args:
    parser = ArgumentParser()
    _ = parser.add_argument("--sha", required=True)
    raw = parser.parse_args()
    sha = cast(object, raw.sha)
    if not isinstance(sha, str) or not sha:
        parser.error("--sha must be a nonempty string")
    return Args(sha)


def main() -> None:
    print(parse_args().sha)
```

The rule checks the boundary using resolved types. It rejects forwarding the namespace to ordinary
functions and unpacking `vars(raw)`. It cannot prove that every field was validated at runtime.
See FastLED’s [typed converter](https://github.com/FastLED/cli/blob/602b5a510feaa318f1210d27815922c7be2d8d24/src/fastled/args.py)
and [Pyrighter #27](https://github.com/forge-ci/pyrighter/issues/27).

## Parallel by default (`--threads`)

Unlike upstream pyright and basedpyright (which run single-threaded unless `--threads` is passed), **pyrighter enables
parallel type-checking by default**:

-   On hosts with 4+ logical CPUs and 4+ tracked files, pyrighter can use `min(cpu_count, 8)` worker
    threads — matching the **4.0× speedup** (`27.31s -> 6.90s` at 8 threads, versus `12.59s` with uncapped `auto`)
    measured on [forge-ci/soldr#5559](https://github.com/forge-ci/soldr/issues/5559).
-   Explicit `--threads <N>` overrides are always respected: pass `--threads 1` to force single-threaded execution, or
    `--threads <N>` to pick an exact worker count.
-   Modes incompatible with multi-threading (`--watch`, `--stats`, `--dependencies`, `--verifytypes`, `--createstub`) and
    runs with fewer than four files use a single process by default. For up to 128 files, automatic scheduling
    also skips worker startup when the source totals less than 64 KiB. Passing `--threads` explicitly bypasses
    these size thresholds.

## Reuse analysis between CLI calls

CLI checks require the analysis daemon, including CI and explicit `--threads` runs. The first check starts it
automatically. Startup or communication failures produce a nonzero exit. There is no disable switch.

```sh
pyrighter .
pyrighter .
pyrighter --daemon-stop
```

Calls from the same directory with the same arguments and analyzer build share a server. Environments may differ,
except for variables that Node and its libraries read once at startup (such as `CI`, `NODE_*`, `NO_COLOR` and `TZ`).
The server serializes requests. After five idle minutes it keeps at most four workers, and fewer when they would
take more than 5% of the available memory. It exits after an hour, or earlier when no worker fits.
`--daemon-stop` stops all servers for the current directory in the current cache location. Up to four invocation
variants can stay active per directory. A fifth replaces the oldest.

The Python CLI starts a detached process with `running_process.daemon.spawn_daemon`. The client negotiates a
backend endpoint with the embedded Running Process v2 broker. Both connections use authenticated local IPC.
The broker keeps a Node analyzer alive on private pipes. While [Running Process #1393](https://github.com/zackees/running-process/pull/1393)
awaits release, the wheel includes its Python handshake module and MIT license under `pyrighter/_vendor`.
The broker uses v2's frozen v1 protobuf envelope. No standalone broker executable is required.

Each check refreshes configuration, the Python search path and project membership, and then consults the
**check ledger**. The ledger stores one verdict per file: its diagnostics and the exact contents of every module
that it imports, directly or indirectly. A check reruns only the files whose verdict no longer holds:

-   An edit costs the edited files and the files that import them.
-   Adding, removing or renaming a module costs the files that import a module with that name.
-   Changes that can affect any import (`__init__.py`, `py.typed`, `.pth` files, archives, search paths), changed
    settings and unverified inputs check the whole project again.
-   Reverting an edit or switching back to a branch finds the earlier verdicts. Clones of a project share them.

The ledger also records how long each file took, so a check starts only as many workers as the remaining work
justifies. File contents are hashed again only if size, timestamps or inode changed.
Interactive `--watch` owns a persistent foreground analyzer. Neither mode requires a separate zccache daemon.
Statistics and dependency reports run fresh analysis inside the server.

Ledgers and V8 bytecode of the analyzer persist in `$XDG_CACHE_HOME/pyrighter` (default `~/.cache/pyrighter`).
Ledgers contain paths, module names and diagnostic messages, which can include code excerpts. They store no complete
source files, environment values or serialized parse trees. A ledger is limited to 32 MiB and the directory to
256 MiB. Stopping the daemon leaves these files available for the next invocation.

Set `PYRIGHTER_DAEMON_TRACE=1` to print the server PID and reuse mode to stderr: `cold` (whole project),
`partial` (new process, some files), `incremental` (warm process, some files), `disk` or `memory` (nothing to check). The PID belongs to the Node analyzer. Keep the cache directory private (mode `0700` on Unix).
It also holds the broker address and authentication key while the server is running. Unix uses local sockets
and Windows uses named pipes. If startup fails, check cache ownership and permissions. If a worker fails,
the check exits with an error. Run `pyrighter --daemon-stop` to restart the entire workspace on its next check.

## Incremental CLI checks

Run `pyrighter --watch` to keep the import graph and parsed files in memory. Content edits update the changed modules
and their dependents. File additions, removals and changes to `py.typed` trigger discovery and import resolution again.
A fresh CLI invocation always performs a fresh check.

For faster feedback, build the optional native watcher from a source checkout with Soldr installed.

```sh
git submodule update --init _vender/zccache
(cd native/watch && soldr cargo install --locked --path .)
pyrighter --watch --verbose
```

The CLI looks for `pyrighter-watch` in `~/.cargo/bin`. Set `PYRIGHTER_WATCH_BINARY` to a trusted absolute path for
a custom installation or to an empty string to disable it. Look for `Native zccache source watcher ready` in verbose
output. The Python and npm packages do not bundle this helper.

The helper uses the Rust `zccache-watcher` library pinned at [zccache PR #2540](https://github.com/forge-ci/zccache/pull/2540)
under `_vender/zccache` ([AGPL-3.0-only](https://github.com/forge-ci/zccache/blob/e29663ea0152a1e5bcf1190af00b170572ffb318/LICENSE)).
It forwards batches of paths after 20 ms of quiet or 50 ms of continuous edits. The CLI verifies file contents before
invalidating cached analysis. The standard watcher stays active for structural changes and takes over if the helper
stops. No zccache daemon is needed.

## Forge CI policy & fleet transition

`pyrighter` is the successor Python type checker for the `forge-ci` fleet:

-   See [forge-ci/ci.yml `docs/policy-python.md`](https://github.com/forge-ci/ci.yml/blob/main/docs/policy-python.md) for
    the fleet Python type-checking policy: parallel `--threads` as the fleet default (from
    [forge-ci/soldr#5559](https://github.com/forge-ci/soldr/issues/5559)) and the fleet transition plan from
    `basedpyright` to `forge-ci/pyrighter`.

## Configuration

pyrighter reads `[tool.pyrighter]` in `pyproject.toml` (or `pyrightconfig.json`). If there's no
`[tool.pyrighter]` section, it falls back to `[tool.basedpyright]`, then to `[tool.pyright]`. Every basedpyright
setting works. To adopt pyrighter in an existing repository, write a baseline once so only new violations fail:

```sh
uvx pyrighter --writebaseline
```

## Credit and license

pyrighter is built on [basedpyright](https://github.com/DetachHead/basedpyright) by detachhead and contributors,
which is built on [pyright](https://github.com/microsoft/pyright) by Microsoft. Both are MIT-licensed; see
[LICENSE.txt](LICENSE.txt), which keeps their copyright notices. basedpyright's documentation covers every setting
pyrighter inherits: <https://docs.basedpyright.com>. Changes pyrighter makes to upstream files are listed in
[PYRIGHTER_PATCHES.md](PYRIGHTER_PATCHES.md).
