# pyright: reportUnusedParameter=false, reportUnusedVariable=false, reportUnreachable=false
# Slice B true-positive sample: SD001-SD006, SD008, PY-002, TYP001-TYP002
import dataclasses
import json
from collections import OrderedDict, defaultdict
from collections.abc import Mapping, MutableMapping
from dataclasses import asdict, dataclass
from typing import IO, Any, NamedTuple, NotRequired, TypeAlias, TypedDict

JsonValue: TypeAlias = None | bool | int | float | str | list["JsonValue"] | dict[str, "JsonValue"]  # E: reportDictRecord
JsonObject: TypeAlias = dict[str, JsonValue]  # E: reportDictRecord
Payload = dict[str, object]  # E: reportDictRecord
Metrics = dict[str, int | float]  # E: reportDictRecord


# 1. Bare dict / untyped bags / wire bags in core logic (SD001, TYP002)
def bare_param(d: dict) -> None: ...  # E: reportDictRecord
def bare_mapping() -> Mapping: ...  # E: reportDictRecord
def bag_any(d: MutableMapping[str, Any]) -> None: ...  # E: reportDictRecord
def bag_obj(d: dict[str, object]) -> None: ...  # E: reportDictRecord
def bag_json(d: JsonObject) -> int:  # E: reportDictRecord
    return 1


def bag_list(rows: list[JsonObject]) -> int:  # E: reportDictRecord
    return len(rows)


def bag_alias(p: Payload) -> None: ...  # E: reportDictRecord


def bag_var() -> None:
    raw: dict[str, Any] = {}  # E: reportDictRecord


# 2. Heterogeneous union & untyped nested dicts (SD003)
def hetero_param(d: dict[str, str | int]) -> None: ...  # E: reportDictRecord
def hetero_ret() -> dict[str, int | float | bool]:  # E: reportDictRecord
    return {}


def hetero_defaultdict(d: defaultdict[str, str | int]) -> None: ...  # E: reportDictRecord
def hetero_ordered(d: OrderedDict[str, str | int]) -> None: ...  # E: reportDictRecord
def nested_float() -> dict[str, dict[str, float]]:  # E: reportDictRecord
    return {}


def hetero_alias_use(m: Metrics) -> None: ...  # E: reportDictRecord


# 3. Struct fields carrying bags (SD006)
@dataclass(frozen=True)
class BadDC:
    wire: JsonObject  # E: reportDictRecord
    stats: dict[str, dict[str, float]]  # E: reportDictRecord
    meta: dict[str, int | str]  # E: reportDictRecord


class BadNT(NamedTuple):
    meta: JsonObject  # E: reportDictRecord


class BadTD(TypedDict):
    extra: dict[str, object]  # E: reportDictRecord
    opt: NotRequired[object]  # E: reportDictRecord
    val: JsonValue  # E: reportDictRecord


FuncBadTD = TypedDict("FuncBadTD", {"raw": JsonObject})  # E: reportDictRecord


# 4. Untyped multi-key record dict literals & dict(k=v, ...) (SD004, SD008)
def ret_lit(h: str):
    return {"host": h, "ok": True}  # E: reportDictRecord


def ret_uniform_record():
    return {"host": "a", "status": "ok"}  # E: reportDictRecord


def yield_lit(h: str):
    yield {"host": h, "count": 1}  # E: reportDictRecord


def assign_lit(h: str) -> None:
    row = {"host": h, "count": 1}  # E: reportDictRecord


def assign_dynamic_uniform_record(stamp: str, reason: str) -> None:
    patch = {"status": "cancelled", "updated_at": stamp, "reason": reason}  # E: reportDictRecord


def spread_lit(base: dict[str, str], h: str) -> None:
    row = {**base, "host": h, "ok": True}  # E: reportDictRecord


def spread_single_override_on_bag(base: dict[str, Any]) -> None:  # E: reportDictRecord
    patched = {**base, "status": "cancelled"}  # E: reportDictRecord


def inline_dumps(h: str) -> str:
    return json.dumps({"host": h, "status": "ok"})  # E: reportDictRecord


def inline_dump(fp: IO[str], h: str) -> None:
    json.dump({"host": h, "count": 1}, fp)  # E: reportDictRecord


def kw_dict(h: str) -> None:
    d = dict(host=h, ok=True)  # E: reportDictRecord


# 5. Untyped string-key subscript, method access & mutation (SD005, TYP001, SD008)
def access_bag(d: dict[str, object]) -> object:  # E: reportDictRecord
    _ = d["host"]  # E: reportUntypedDictAccess
    d["host"] = "a"  # E: reportUntypedDictAccess
    del d["host"]  # E: reportUntypedDictAccess
    _ = d.get("host", "")  # E: reportUntypedDictAccess
    _ = d.pop("host", None)  # E: reportUntypedDictAccess
    _ = d.setdefault("host", "a")  # E: reportUntypedDictAccess
    _ = "host" in d  # E: reportUntypedDictAccess
    d.update({"host": "b"})  # E: reportUntypedDictAccess
    d.update(host="c", ok=True)  # E: reportUntypedDictAccess
    return d


def access_unannotated(d):
    return d["host"]  # E: reportUntypedDictAccess


# pyrighter: edge
def edge_mutates_bag(d: dict[str, object]) -> str:
    d["host"] = "x"  # E: reportUntypedDictAccess
    return str(d["host"])


# 6. dataclasses.asdict() erasure (SD008)
@dataclass(frozen=True)
class Point:
    x: int
    y: int


def erase_1(p: Point) -> object:
    return dataclasses.asdict(p)  # E: reportDataclassErasure


def erase_2(p: Point) -> object:
    return asdict(p)  # E: reportDataclassErasure
