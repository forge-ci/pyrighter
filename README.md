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
# pyrighter 0.2.0 (basedpyright 1.40.3) - more right than pyright
uvx pyrighter src/
```

## What's different

pyrighter adds a `"pyrighter"` type-checking mode, and makes it the default. It is basedpyright's `"recommended"`
mode plus the rules below, each set to `error`. The rules are **off** in every basedpyright mode (`off`, `basic`,
`standard`, `strict`, `recommended`, `all`), so an existing `typeCheckingMode` setting keeps behaving as it did.

| Rule                    | Flags                                                                                                                                                                                                                                                                                 | Fix                                                        | Real-world origin                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `reportSysPathMutation` | `sys.path.insert/append/extend(...)`, `sys.path[...] = ...`, `sys.path += ...`, `sys.path = ...`, `site.addsitedir(...)`                                                                                                                                                              | make it a real package; run it with `uv run` / `uvx`       | agents patching `sys.path.insert(0, ...)` so a script can import its sibling |
| `reportDictRecord`      | dicts used as records: any `dict`/`Mapping` returned or stored in a dataclass field; nested (`dict[str, dict[...]]`) or untyped (`dict[str, object]`, `dict[str, Any]`) maps as parameters or variables; `{"name": ..., "count": ...}` literals with fixed keys and mixed value types | a frozen `@dataclass`                                      | agents passing `dict[str, dict[str, Any]]` through a program                 |
| `reportTupleRecord`     | fixed-length tuples used as records: `-> tuple[int, list[str], int]`, `list[tuple[str, str]]`, and unpacking a first-party function's record tuple (`a, b = f()`)                                                                                                                     | a frozen `@dataclass` (`tuple[X, ...]` sequences are fine) | agents returning three-slot tuples nobody can read                           |
| `reportStringlyTyped`   | a first-party `str` (or `Literal[...]`) variable, parameter or attribute compared against 2+ distinct string literals with `==`, `!=`, `in` or `match`/`case`                                                                                                                         | `enum.StrEnum`                                             | agents branching on `mode == "fast"` / `mode == "slow"`                      |

`reportDictRecord` and `reportTupleRecord` port [forge-ci/ci.yml](https://github.com/forge-ci/ci.yml)'s `PY-002`
checker. Allowed by design: flat scalar lookup maps (`dict[str, int]`) as parameters and variables, indexes of
dataclasses (`dict[str, Entry]`), and serialization-boundary documents whose values are one of the type aliases
`JsonValue`, `JsonObject`, `JsonDict`, `JSON`, `TomlValue`, `TomlDict`, `YamlValue`.

## Parallel by default (`--threads`)

Unlike upstream pyright and basedpyright (which run single-threaded unless `--threads` is passed), **pyrighter enables
parallel type-checking by default**:

-   On hosts with 4+ logical CPUs and 4+ tracked files, pyrighter automatically runs with `min(cpu_count, 8)` worker
    threads — matching the **4.0× speedup** (`27.31s -> 6.90s` at 8 threads, versus `12.59s` with uncapped `auto`)
    measured on [forge-ci/soldr#5559](https://github.com/forge-ci/soldr/issues/5559).
-   Explicit `--threads <N>` overrides are always respected: pass `--threads 1` to force single-threaded execution, or
    `--threads <N>` to pick an exact worker count.
-   Modes incompatible with multi-threading (`--watch`, `--stats`, `--dependencies`, `--verifytypes`, `--createstub`) and
    small runs (`< 4` tracked files) automatically fall back to single-threaded in-process execution.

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
