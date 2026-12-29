# pyright: reportUnusedParameter=false, reportUnusedVariable=false, reportUnreachable=false
# reportDictRecord / reportTupleRecord: ported from forge-ci/ci.yml's PY-002 checker and reconciled
# with gh-runner's zero-FP homogeneous-map policy (Slice B #10 / Slice C #11).
from collections import defaultdict
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, TypeAlias

# pyrighter: edge
JsonValue: TypeAlias = None | int | str | list["JsonValue"] | dict[str, "JsonValue"]
# pyrighter: edge
YamlValue: TypeAlias = None | int | str | list["YamlValue"] | dict[str, "YamlValue"]
# pyrighter: edge
TomlValue: TypeAlias = int | str | list["TomlValue"] | dict[str, "TomlValue"]


@dataclass(frozen=True)
class Entry:
    a: int


# --- returns
def ret_tuple() -> tuple[int, list[str], int]: ...  # E: reportTupleRecord
def ret_opt_tuple() -> tuple[int, str] | None: ...  # E: reportTupleRecord
def ret_seq() -> tuple[str, ...]: ...
def ret_list() -> list[int]: ...
def ret_dict() -> dict[str, int]: ...
def ret_mapping() -> Mapping[str, int]: ...
def ret_defaultdict() -> defaultdict[str, int]: ...
def ret_index() -> dict[str, Entry]: ...


# --- dataclass fields: homogeneous maps allowed; tuples & bags banned
@dataclass(frozen=True)
class R:
    a: dict[str, str]
    b: tuple[int, int]  # E: reportTupleRecord
    c: list[int]
    d: dict[str, object]  # E: reportDictRecord


class Plain:
    a: dict[str, int]


# --- wire boundary documents are banned outside typed parse edges
def boundary(env: dict[str, str]) -> dict[str, JsonValue]: ...  # E: reportDictRecord
def boundary2() -> dict[str, YamlValue] | None: ...  # E: reportDictRecord


def parse_toml_doc(raw: dict[str, TomlValue]) -> Entry:
    return Entry(a=1)


# --- parameters and variables
def nested(jobs: dict[str, dict[str, dict[str, YamlValue]]]) -> None: ...  # E: reportDictRecord
def untyped(pkg: dict[str, object], pairs: list[tuple[str, str]]) -> None: ...  # E: reportDictRecord, reportTupleRecord
def explicit_any(raw: Mapping[str, Any]) -> None: ...  # E: reportDictRecord


def variables() -> None:
    triggers: dict[str, dict[str, int]] = {}  # E: reportDictRecord
    seen: dict[str, Entry] = {}
    print(triggers, seen)


def allowed(
    env: Mapping[str, str],
    counts: dict[str, int],
    by_id: dict[int, Entry],
    groups: dict[str, list[Entry]],
    opt: dict[str, Path | None],
) -> None: ...


# --- aliases are judged as the shape they name
Nested = dict[str, dict[str, int]]  # E: reportDictRecord
Pair = tuple[int, str]
A: TypeAlias = dict[str, object]  # E: reportDictRecord


def alias_f(x: Nested) -> Pair: ...  # E: reportDictRecord, reportTupleRecord
def alias_g(a: A) -> None: ...  # E: reportDictRecord


Inner = dict[str, int]
Outer = dict[str, Inner]  # E: reportDictRecord
Again = Outer  # E: reportDictRecord


def alias_transitive(o: Again) -> None: ...  # E: reportDictRecord


Flat = dict[str, str]
Index = dict[str, Entry]
Seq = tuple[str, ...]


def alias_ok(env: Flat, idx: Index) -> Seq: ...
def alias_ok2() -> Index: ...


@dataclass(frozen=True)
class R2:
    by_id: Index
    names: Seq
    m: Flat


# --- dict literals with fixed keys and mixed value types are records
def make_record() -> object:
    return {"name": "x", "count": 1}  # E: reportDictRecord


def make_lookup() -> object:
    return {"a": 1, "b": 2}  # E: reportDictRecord


def make_flag_table() -> object:
    return {"-p": "pkg", "--jobs": 4}  # keys that aren't field names: a lookup table


LOOKUP_CONST = {"a": 1, "b": 2}  # uniform constant lookup table is allowed
record = {"name": "x", "count": 1}  # E: reportDictRecord


# --- unpacking a first-party record tuple
def pair() -> tuple[int, str]: ...  # E: reportTupleRecord


first, second = pair()  # E: reportTupleRecord
quotient, remainder = divmod(7, 2)  # library code is not ours to fix


# --- FastLED DCT001 / DCT002 parity
def dct001_complex_dict(cfg: dict[str, str | int | float]) -> None: ...  # E: reportDictRecord
def dct001_complex_key(cfg: dict[str | int | float, str]) -> None: ...  # E: reportDictRecord
def dct002_complex_tuple(row: tuple[int, str, float]) -> None: ...  # E: reportTupleRecord
