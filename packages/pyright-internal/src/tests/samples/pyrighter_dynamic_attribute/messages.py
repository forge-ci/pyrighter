# reportDynamicAttributeAccess: the message names the field when the object's type declares it.
import os
from typing import Any, ClassVar


class Run:
    kind: ClassVar[str] = "run"

    def __init__(self) -> None:
        self.name = "a"


class Job:
    title = ""


def make() -> Run:
    return Run()


def declared(run: Run) -> None:
    getattr(run, "name", None)
    setattr(run, "name", "b")
    delattr(run, "name")
    hasattr(run, "name")
    getattr(Run, "kind")
    getattr(os, "sep")
    getattr(make(), "name")


def undeclared(run: Run, name: str, both: Run | Job, anything: Any) -> None:
    getattr(run, "nome", None)
    getattr(run, name)
    getattr(both, "name")
    getattr(anything, "name")
    getattr(Run, "name")
    getattr(os, "killpg", None)
