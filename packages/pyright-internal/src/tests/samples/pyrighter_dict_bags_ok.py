# pyright: reportUnusedParameter=false, reportUnusedVariable=false, reportUnreachable=false
# Slice B false-positive guard sample: MUST emit 0 diagnostics across reportDictRecord,
# reportUntypedDictAccess, and reportDataclassErasure.
import os
import re
import sys
from collections import Counter
from collections.abc import Mapping
from dataclasses import dataclass
from enum import Enum
from pathlib import Path
from typing import NewType, NotRequired, Optional, TypedDict, TypeGuard

LaneName = NewType("LaneName", str)


@dataclass(frozen=True)
class FactInt:
    v: int


@dataclass(frozen=True)
class FactStr:
    v: str


FactNode = FactInt | FactStr


def adt_dict_ok() -> dict[str, FactNode]:
    out: dict[str, FactNode] = {}
    out["forge.powerPolicy.cap"] = FactInt(100)
    out["forge.powerPolicy.name"] = FactStr("c1")
    return out


def is_readonly_mapping(raw: object) -> TypeGuard[Mapping[object, object]]:
    return isinstance(raw, Mapping)


def narrow_int(obj: Mapping[object, object], key: str) -> int:
    val = obj.get(key)
    return val if isinstance(val, int) else 0


class Mode(Enum):
    WARM = 1
    COLD = 2


@dataclass(frozen=True)
class Slot:
    name: str
    count: int


@dataclass(frozen=True)
class Snap:
    by_lane: dict[LaneName, Slot]
    counts: dict[str, int]
    nested_domain: dict[str, dict[LaneName, Slot]]


class HostVersions(TypedDict):
    host: str
    rev: str


class VersionsReport(HostVersions):
    dirty: bool


class HoldReport(TypedDict):
    hold_reason: NotRequired[str]


class SlotsEvent(TypedDict):
    kind: str
    count: int


class ReadyEvent(TypedDict):
    kind: str
    ready: bool


PublishedEvent = SlotsEvent | ReadyEvent
Layer = TypedDict("Layer", {"name": str, "size": int})


# TypedDicts: returns, literals, unions, subscripts, mutations
def td_ok(v: VersionsReport, h: HoldReport, ev: PublishedEvent, layer: Layer) -> VersionsReport:
    _ = (v["host"], h.get("hold_reason", ""), "hold_reason" in h, ev["kind"], layer["name"])
    h.setdefault("hold_reason", "none")
    h.update({"hold_reason": "busy"})
    h.pop("hold_reason", None)
    return {"host": "a", "rev": "1", "dirty": False}


def td_opt(ok: bool) -> Optional[HostVersions]:
    return {"host": "a", "rev": "1"} if ok else None


def td_list() -> list[HostVersions]:
    return [{"host": "a", "rev": "1"}]


def td_union() -> PublishedEvent:
    return {"kind": "slots", "count": 2}


# Homogeneous maps & stdlib safe indexables
def maps_ok(
    headers: dict[str, str],
    ro: Mapping[str, str],
    counts: dict[str, int],
    paths: dict[str, Path],
    opt: dict[str, str | None],
    by_host: dict[str, HostVersions],
    c: Counter[str],
    line: str,
    argv: list[str],
) -> dict[str, str]:
    headers["Accept"] = "application/json"
    headers.update({"X-Test": "1"})
    _ = (ro.get("Accept", ""), counts.get("ok", 0), by_host["a"]["rev"])
    counts["ok"] = counts.get("ok", 0) + 1
    c["hits"] += 1
    _ = ("error" in line, "--dry-run" in argv, "os" in sys.modules, sys.modules.get("os"))
    m = re.match(r"(?P<host>\w+)", line)
    _ = m["host"] if m else ""
    env = os.environ.copy()
    env["FOO"] = "1"
    env.update({"BAR": "2"})
    _ = {**os.environ, "FOO": "1", "BAR": "2"}
    _ = {**os.environ, "FOO": "1"}
    return dict(os.environ, FOO="1", BAR="2")


# Constant uniform lookup & flag tables
LABELS = {"ok": "OK", "bad": "BAD"}
WEIGHTS = {"small": 1, "large": 10}
MODES = {"warm": Mode.WARM, "cold": Mode.COLD}
FLAGS = {"-p": "pkg", "--jobs": 4}


# Typed edge functions (parse_* / # pyrighter: edge / # stringly: edge / # typing: edge)
def parse_slot(doc: dict[str, object]) -> Slot:
    return Slot(name=str(doc["name"]), count=int(str(doc.get("count", 0))))


# stringly: edge
def load_slot(doc: dict[str, object]) -> Slot:
    return Slot(name=str(doc["name"]), count=1 if "count" in doc else 0)
