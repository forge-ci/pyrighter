# pyright: reportUnusedParameter=false, reportUnusedVariable=false, reportUnreachable=false
# Slice A true-positive sample: STR001-STR005 / TYP004-TYP005
from dataclasses import dataclass
from enum import Enum, StrEnum
from typing import Literal, NamedTuple, TypedDict

from pyrighter_stringly_models import ImportedJob, ImportedMode, ImportedStrMode

# --- reportStrEnum (STR005 / TYP005)
class BadStrEnum(StrEnum):  # E: reportStrEnum
    FAST = "fast"
    SLOW = "slow"


class BadMixinEnum(str, Enum):  # E: reportStrEnum
    ON = "on"
    OFF = "off"


class IndirectBase(str, Enum):  # E: reportStrEnum
    pass


class IndirectChild(IndirectBase):  # E: reportStrEnum
    B = "b"


def compare_strenum(m: BadStrEnum, imp: ImportedStrMode) -> bool:
    a = m == "fast"  # E: reportStrEnum
    b = imp == "a"  # E: reportStrEnum
    return a or b


# --- reportStringLiteralUnion (STR004 / TYP005)
ModeLit = Literal["fast", "slow"]  # E: reportStringLiteralUnion
SplitLit = Literal["a"] | Literal["b"]  # E: reportStringLiteralUnion


def take_lit(level: Literal["low", "high"]) -> int:  # E: reportStringLiteralUnion
    return 1


# --- reportStringlyTypedField (STR002)
StatusAlias = str | None


@dataclass(frozen=True)
class Record:
    mode: str  # E: reportStringlyTypedField
    trust_state: StatusAlias = None  # E: reportStringlyTypedField
    label: str = "a"  # "alpha" | "beta"  # E: reportStringlyTypedField
    cancellation_actor: str = ""  # E: reportStringlyTypedField
    cancel_disposition: str = ""  # E: reportStringlyTypedField


class RowTuple(NamedTuple):
    kind: str  # E: reportStringlyTypedField


# --- reportStringlyTyped (STR001 / TYP004)
def multi_branch(flavor: str) -> int:
    if flavor == "fast":  # E: reportStringlyTyped
        return 1
    elif flavor == "slow":  # E: reportStringlyTyped
        return 2
    return 0


def single_closed_set_name(status: str) -> bool:
    return status == "failed"  # E: reportStringlyTyped


def wrapped_normalization(status: str) -> bool:
    return status.strip().lower() == "paid"  # E: reportStringlyTyped


class BookingWire(TypedDict):
    status: str
    payment_split_mode: str


def dict_key_and_str_wrapper(row: BookingWire) -> bool:
    a = row["status"] == "cancelled"  # E: reportStringlyTyped
    b = str(row.get("payment_split_mode") or "solo") == "upfront_fee_direct_pay"  # E: reportStringlyTyped
    return a or b


def membership(x: str) -> bool:
    return x in ("warm", "cold")  # E: reportStringlyTyped


def matching(color: str) -> int:
    match color:  # E: reportStringlyTyped
        case "red":
            return 1
        case "blue" | "green":
            return 2
        case _:
            return 0


def check_imported_job(job: ImportedJob) -> bool:
    return job.state == "done" or job.state == "failed"  # E: reportStringlyTyped, reportStringlyTyped


# --- reportEnumValueLeakage (STR003)
class Mode(Enum):
    FAST = "fast"
    SLOW = "slow"


def leak_member() -> list[str]:
    return [Mode.FAST.value, Mode.FAST.name, ImportedMode.SLOW.value]  # E: reportEnumValueLeakage, reportEnumValueLeakage, reportEnumValueLeakage


def leak_instance(m: Mode) -> str:
    return m.value  # E: reportEnumValueLeakage
