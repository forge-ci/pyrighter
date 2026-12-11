# pyright: reportUnusedParameter=false, reportUnusedVariable=false, reportUnreachable=false
# reportStringlyTyped: real-world origin -- agents threading `mode: str` through a program and branching on
# `mode == "fast"` / `mode == "slow"` instead of declaring an `enum.StrEnum`.
import sys
from enum import StrEnum
from typing import Literal


def handle(mode: str) -> int:
    if mode == "fast":  # E: reportStringlyTyped
        return 1
    elif mode == "slow":  # E: reportStringlyTyped
        return 2
    return 0


def membership(kind: str) -> bool:
    return kind in ("a", "b")  # E: reportStringlyTyped


def matching(color: str) -> int:
    match color:  # E: reportStringlyTyped
        case "red":
            return 1
        case "blue" | "green":
            return 2
        case _:
            return 0


def literal_param(level: Literal["low", "high"]) -> int:
    if level == "low":  # E: reportStringlyTyped
        return 1
    if level == "high":  # E: reportStringlyTyped
        return 2
    return 0


class Job:
    def __init__(self, state: str) -> None:
        self.state = state

    def finished(self) -> bool:
        return self.state == "done" or self.state == "failed"  # E: reportStringlyTyped, reportStringlyTyped


# --- allowed
class Mode(StrEnum):
    FAST = "fast"
    SLOW = "slow"


def with_enum(mode: Mode) -> int:
    return 1 if mode == Mode.FAST else 2


def single(name: str) -> bool:
    return name == "x"


def other_single(name: str) -> bool:
    return name == "y"


def platform() -> bool:
    return sys.platform == "win32" or sys.platform == "darwin"


if __name__ == "__main__":
    pass
