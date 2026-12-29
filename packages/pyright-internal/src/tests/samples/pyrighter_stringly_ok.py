# pyright: reportUnusedParameter=false, reportUnusedVariable=false, reportUnusedFunction=false, reportUnreachable=false
# Slice A false-positive guard sample: MUST emit 0 diagnostics across all Slice A rules.
import ast
import http
import os
import re
import sys
import urllib.parse
from dataclasses import dataclass
from enum import Enum, Flag, IntEnum
from pathlib import Path
from typing import Literal, NewType, TypedDict, overload

FreeText = NewType("FreeText", str)


class Mode(Enum):
    FAST = "fast"
    SLOW = "slow"


class Priority(IntEnum):
    LOW = 1
    HIGH = 2


class Perms(Flag):
    READ = 1
    WRITE = 2


class EnvKey(Enum):
    CI = "CI"


# pyrighter: edge wire DTO
class WireSnapshot(TypedDict):
    status: str
    mode: Literal["warm", "cold"]


# pyrighter: edge registry enum
class CustomRegistryKey(Enum):
    ALPHA = "ALPHA"


@dataclass(frozen=True)
class Report:
    name: str
    mode: Mode
    reason: FreeText


def good_enum_usage(m: Mode) -> int:
    match m:
        case Mode.FAST:
            return 1
        case Mode.SLOW:
            return 2


def good_single_literal_and_non_tags(
    name: str, arg: str, hostname: str, line: str, row: dict[str, int], label: str
) -> bool:
    a = name == "staging"
    b = arg == "-p" or arg == "--jobs"
    c = ":" in hostname
    d = "warm" in line
    e = "name" in row
    f = name == "" or name == "Has Space" or name == "text/html" or name == "GET" or name == "0"
    g = name.startswith("attest-")
    h = os.environ.get("MODE") == "prod" or str(label).strip() == "alice"
    return a or b or c or d or e or f or g or h


def good_stdlib_attributes(
    url: str, p: Path, node: ast.ImportFrom, m: re.Match[str]
) -> bool:
    parsed = urllib.parse.urlparse(url)
    return (
        sys.platform == "win32"
        or sys.platform == "darwin"
        or os.name == "nt"
        or parsed.scheme == "https"
        or p.parent.name == "bin"
        or node.module == "os"
        or m.group(1) == "some"
        or http.HTTPStatus.OK.value == 200
    )


def good_exempt_enum_and_non_enum_value(p: Path) -> list[str]:
    return [EnvKey.CI.value, CustomRegistryKey.ALPHA.value, p.name]


# Single-member and non-string Literals
SingleTag = Literal["json"]
IntChoice = Literal[1, 2]
EnumChoice = Literal[Mode.FAST, Mode.SLOW]


@overload
def load(fmt: Literal["text"]) -> str: ...
@overload
def load(fmt: Literal["bytes"]) -> bytes: ...
# pyrighter: edge
def load(fmt: str) -> str | bytes:
    return b"" if fmt == "bytes" else ""


# Edge functions (all 3 marker dialects + main/parse_*)
def main(argv: list[str]) -> int:
    return 0 if argv and argv[0] == "run" else 1


def parse_mode(raw: str) -> Mode:
    if raw == "fast":
        return Mode.FAST
    return Mode.SLOW


def _parse_private_mode(raw: str) -> Mode:
    return Mode.FAST if raw == "fast" else Mode.SLOW


# stringly: edge (journal wire)
def mode_to_wire(m: Mode) -> str:
    return m.value


def decode_row(raw: str) -> bool:  # typing: edge DB row
    return raw in ("paid", "pending")


# Wire TypedDicts require str fields for json.dumps() serialization
class WireReport(TypedDict):
    status: str
    phase: str


def to_wire_report(m: Mode) -> WireReport:
    return {"status": m.value, "phase": m.name}


if __name__ == "__main__":
    pass
