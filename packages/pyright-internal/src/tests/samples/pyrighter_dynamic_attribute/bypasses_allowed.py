# reportDynamicAttributeAccess: the attributes of an object as a whole.
import json
from argparse import Namespace
from types import MappingProxyType
from typing import Any


class Overrides:
    """A class that overrides one of these methods has to call the next one."""

    def __setattr__(self, name: str, value: object) -> None:
        super().__setattr__(name, value)

    def __delattr__(self, name: str) -> None:
        super(Overrides, self).__delattr__(name)

    def __getattribute__(self, name: str) -> Any:
        return super().__getattribute__(name)


def whole(run: Namespace, other: dict[str, int]) -> object:
    print(vars()["run"], locals()["run"])
    print(json.dumps(run.__dict__), json.dumps(vars(run)))
    print(Namespace(**vars(run)), {**run.__dict__, "name": "b"})
    print(set(vars(run)) == {"name"}, vars(run) == {"name": "b"})
    print([name for name in vars(run)], vars(run).items(), run.__dict__.keys(), run.__dict__.copy())
    print(vars(run) in [{}], MappingProxyType(run.__dict__))
    print(other["name"], "name" in other, other.get("name"))
    fields = vars(run)
    print(json.dumps(fields), list(fields))
    return fields


def reused(run: Namespace, other: dict[str, object]) -> None:
    """`values` isn't always the attributes of an object."""
    values = vars(run)
    values = other
    print(values["name"])


def another_scope(values: dict[str, int], fields: dict[str, int]) -> None:
    print(values["name"], fields.get("name"))


def define(cls: Any, setter: object) -> None:
    cls.__setattr__ = setter
