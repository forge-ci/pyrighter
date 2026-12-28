from dataclasses import dataclass
from enum import Enum, StrEnum


@dataclass(frozen=True)
class ImportedJob:
    state: str
    name: str


class ImportedMode(Enum):
    FAST = "fast"
    SLOW = "slow"


class ImportedStrMode(StrEnum):
    A = "a"
    B = "b"
