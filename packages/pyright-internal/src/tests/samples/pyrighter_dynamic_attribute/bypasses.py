# reportDynamicAttributeAccess: the ways round getattr and setattr.
import builtins
import inspect
import operator
from builtins import vars as fields
from dataclasses import dataclass
from inspect import getattr_static
from typing import Any


@dataclass
class Run:
    name: str


class Frozen:
    """Doesn't override `__setattr__`, so `super()` only gets round the type checker."""

    def __init__(self) -> None:
        super().__setattr__("name", "a")  # E: reportDynamicAttributeAccess
        self.__dict__["name"] = "a"  # E: reportDynamicAttributeAccess


# --- __dict__


def by_dict(run: Run, name: str, anything: Any) -> None:
    print(run.__dict__["name"])  # E: reportDynamicAttributeAccess
    print(run.__dict__[name])  # E: reportDynamicAttributeAccess
    run.__dict__["name"] = "b"  # E: reportDynamicAttributeAccess
    run.__dict__["name"] += "b"  # E: reportDynamicAttributeAccess
    del run.__dict__["name"]  # E: reportDynamicAttributeAccess
    print("name" in run.__dict__)  # E: reportDynamicAttributeAccess
    print("name" not in run.__dict__)  # E: reportDynamicAttributeAccess
    run.__dict__.get("name")  # E: reportDynamicAttributeAccess
    run.__dict__.pop("name")  # E: reportDynamicAttributeAccess
    run.__dict__.setdefault("name", "b")  # E: reportDynamicAttributeAccess
    run.__dict__.update(name="b")  # E: reportDynamicAttributeAccess
    run.__dict__ |= {"name": "b"}  # E: reportDynamicAttributeAccess
    run.__dict__.__getitem__("name")  # E: reportDynamicAttributeAccess
    read = run.__dict__.get  # E: reportDynamicAttributeAccess
    read("name")
    operator.__dict__["add"] = None  # E: reportDynamicAttributeAccess
    print(Run.__dict__["__init__"])  # E: reportDynamicAttributeAccess
    print(anything.__dict__["name"])  # E: reportDynamicAttributeAccess


# --- vars


def by_vars(run: Run) -> None:
    print(vars(run)["name"])  # E: reportDynamicAttributeAccess
    vars(run)["name"] = "b"  # E: reportDynamicAttributeAccess
    print("name" in vars(run))  # E: reportDynamicAttributeAccess
    vars(run).get("name")  # E: reportDynamicAttributeAccess
    vars(run).update(name="b")  # E: reportDynamicAttributeAccess
    builtins.vars(run).get("name")  # E: reportDynamicAttributeAccess
    fields(run).get("name")  # E: reportDynamicAttributeAccess


# --- A name for either of them


def by_alias(run: Run) -> None:
    by_name = run.__dict__
    print(by_name["name"])  # E: reportDynamicAttributeAccess
    by_name["name"] = "b"  # E: reportDynamicAttributeAccess
    annotated: dict[str, object] = vars(run)
    print("name" in annotated)  # E: reportDynamicAttributeAccess
    annotated.get("name")  # E: reportDynamicAttributeAccess


# --- The methods behind them


def by_method(run: Run, anything: Any) -> None:
    run.__setattr__("name", "b")  # E: reportDynamicAttributeAccess
    run.__delattr__("name")  # E: reportDynamicAttributeAccess
    run.__getattribute__("name")  # E: reportDynamicAttributeAccess
    Run.__setattr__(run, "name", "b")  # E: reportDynamicAttributeAccess
    anything.__setattr__("name", "b")  # E: reportDynamicAttributeAccess
    put = run.__setattr__  # E: reportDynamicAttributeAccess
    put("name", "b")
    inspect.getattr_static(run, "name")  # E: reportDynamicAttributeAccess
    getattr_static(run, "name", None)  # E: reportDynamicAttributeAccess
