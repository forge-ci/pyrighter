# Diagnostics that ty reports and pyright stays silent about.
import ctypes
import os
import sys
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any, ClassVar

from . import pyrighter_ty_parity_mod as mod, pyrighter_ty_parity_reexport as reexport


# --- reportPlatformSpecificMember

IS_WINDOWS = sys.platform == "win32"


def unguarded(error: OSError) -> None:
    print(ctypes.windll)  # E: reportPlatformSpecificMember
    print(error.winerror)  # E: reportPlatformSpecificMember


def guarded() -> None:
    if sys.platform == "win32":
        print(ctypes.windll)
    if os.name == "nt":
        print(ctypes.windll)
    if hasattr(ctypes, "windll"):
        print(ctypes.windll)
    print(ctypes.windll if hasattr(ctypes, "windll") else None)
    if not hasattr(ctypes, "windll"):
        print(ctypes.windll)  # E: reportPlatformSpecificMember
    else:
        print(ctypes.windll)
    print(IS_WINDOWS and ctypes.windll)
    print(ctypes.cdll)
    print(os.getuid())


def returns_early() -> None:
    if sys.platform != "win32":
        return
    print(ctypes.windll)


def asserts() -> None:
    assert sys.platform == "win32"
    print(ctypes.windll)


def handles_other_platforms() -> None:
    if sys.platform == "win32":
        return
    print(ctypes.windll)  # E: reportPlatformSpecificMember


# --- reportModuleAttributeReassignment


def fake(path: str) -> int:
    return len(path) + 1


def patch(anything: Any) -> None:
    original = mod.load
    mod.load = fake  # E: reportModuleAttributeReassignment
    mod.load = lambda _: 0  # E: reportModuleAttributeReassignment
    mod.Agent = Other  # E: reportModuleAttributeReassignment
    mod.load = original
    mod.load = anything
    mod.setting = 2
    reexport.load = fake  # E: reportModuleAttributeReassignment


class Other:
    pass


# --- reportUninitializedAugmentedAttribute


class Mixin:
    declared: int

    def bump(self) -> None:
        self.count += 1  # E: reportUninitializedAugmentedAttribute
        self.declared += 1
        self.assigned += 1

    def read(self) -> int:
        return self.count  # E: reportUninitializedAugmentedAttribute

    def reset(self) -> None:
        self.assigned = 0


class Base:
    total = 0


class Child(Base):
    def bump(self) -> None:
        self.total += 1


class Dynamic:
    def __getattr__(self, name: str) -> int:
        return 0

    def bump(self) -> None:
        self.count += 1


# --- reportReadOnlyOverride


class Hooks:
    sleep: Callable[[], Awaitable[None]]
    notify: Callable[[], None]
    anything: Any
    flag: bool | None
    kind: ClassVar[str] = ""


class MethodHooks(Hooks):
    async def sleep(self) -> None: ...  # E: reportReadOnlyOverride

    def __init__(self) -> None:
        self.notify = print

    def anything(self) -> None: ...


@dataclass(frozen=True)
class FrozenHooks(Hooks):
    flag: bool | None = None  # E: reportReadOnlyOverride
    kind: ClassVar[str] = "frozen"


@dataclass
class MutableHooks(Hooks):
    flag: bool | None = None
