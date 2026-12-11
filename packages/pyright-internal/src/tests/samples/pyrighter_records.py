# pyright: reportUnusedParameter=false, reportUnusedVariable=false, reportUnreachable=false
# reportDictRecord / reportTupleRecord: ported from forge-ci/ci.yml's PY-002 checker
# (ci_lint/typed_records.py and ci_lint/tests/test_typed_records.py). Real-world origin: agents returning
# `tuple[int, list[str], int]` and passing `dict[str, dict[str, Any]]` around instead of a frozen dataclass.
from collections import defaultdict
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, TypeAlias

JsonValue: TypeAlias = None | int | str | list["JsonValue"] | dict[str, "JsonValue"]
YamlValue: TypeAlias = None | int | str | list["YamlValue"] | dict[str, "YamlValue"]
TomlValue: TypeAlias = int | str | list["TomlValue"] | dict[str, "TomlValue"]


@dataclass(frozen=True)
class Entry:
    a: int


# --- returns
def ret_tuple() -> tuple[int, list[str], int]: ...  # E: reportTupleRecord
def ret_opt_tuple() -> tuple[int, str] | None: ...  # E: reportTupleRecord
def ret_seq() -> tuple[str, ...]: ...
def ret_list() -> list[int]: ...
def ret_dict() -> dict[str, int]: ...  # E: reportDictRecord
def ret_mapping() -> Mapping[str, int]: ...  # E: reportDictRecord
def ret_defaultdict() -> defaultdict[str, int]: ...  # E: reportDictRecord
def ret_index() -> dict[str, Entry]: ...


# --- dataclass fields are judged like returns; plain class fields like variables
@dataclass(frozen=True)
class R:
    a: dict[str, str]  # E: reportDictRecord
    b: tuple[int, int]  # E: reportTupleRecord
    c: list[int]


class Plain:
    a: dict[str, int]


# --- boundary documents
def boundary(env: dict[str, str]) -> dict[str, JsonValue]: ...
def boundary2() -> dict[str, YamlValue] | None: ...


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
    raw: dict[str, TomlValue],
    opt: dict[str, Path | None],
) -> None: ...


# --- aliases are judged as the shape they name
Nested = dict[str, dict[str, int]]
Pair = tuple[int, str]
A: TypeAlias = dict[str, object]


def alias_f(x: Nested) -> Pair: ...  # E: reportDictRecord, reportTupleRecord
def alias_g(a: A) -> None: ...  # E: reportDictRecord


Inner = dict[str, int]
Outer = dict[str, Inner]
Again = Outer


def alias_transitive(o: Again) -> None: ...  # E: reportDictRecord


Flat = dict[str, str]
Index = dict[str, Entry]
Seq = tuple[str, ...]
Doc = dict[str, JsonValue]


def alias_ok(env: Flat, idx: Index) -> Seq: ...
def alias_ok2() -> Index: ...
def alias_doc(d: Doc) -> Doc: ...


@dataclass(frozen=True)
class R2:
    by_id: Index
    names: Seq
    m: Flat  # E: reportDictRecord


# --- dict literals with fixed keys and mixed value types are records
def make_record() -> object:
    return {"name": "x", "count": 1}  # E: reportDictRecord


def make_lookup() -> object:
    return {"a": 1, "b": 2}


def make_flag_table() -> object:
    return {"-p": "pkg", "--jobs": 4}  # keys that aren't field names: a lookup table


def make_doc() -> JsonValue:
    return {"name": "x", "count": 1}


record = {"name": "x", "count": 1}  # E: reportDictRecord


# --- unpacking a first-party record tuple
def pair() -> tuple[int, str]: ...  # E: reportTupleRecord


first, second = pair()  # E: reportTupleRecord
quotient, remainder = divmod(7, 2)  # library code is not ours to fix
