# reportDynamicAttributeAccess: every form, under every name it can have.
import builtins
import builtins as b
import operator
import unittest.mock
from builtins import setattr as put
from collections.abc import Callable
from dataclasses import dataclass
from operator import attrgetter, attrgetter as getter
from typing import Any
from unittest import mock
from unittest.mock import patch, patch as p

import pytest
from pytest import MonkeyPatch
from pytest_mock import MockerFixture

import reexport
from reexport import patch_by_name, read_by_name


@dataclass(frozen=True)
class Run:
    name: str

    def __post_init__(self) -> None:
        object.__setattr__(self, "name", self.name.strip())  # E: reportDynamicAttributeAccess


# --- builtins


def reads(run: Run, name: str, anything: Any) -> None:
    getattr(run, "name")  # E: reportDynamicAttributeAccess
    getattr(run, "name", None)  # E: reportDynamicAttributeAccess
    getattr(run, name)  # E: reportDynamicAttributeAccess
    getattr(anything, "name", "")  # E: reportDynamicAttributeAccess
    builtins.getattr(run, "name")  # E: reportDynamicAttributeAccess
    b.getattr(run, "name")  # E: reportDynamicAttributeAccess
    read_by_name(run, "name")  # E: reportDynamicAttributeAccess
    reexport.read_by_name(run, "name")  # E: reportDynamicAttributeAccess
    hasattr(run, "name")  # E: reportDynamicAttributeAccess
    operator.attrgetter("name")(run)  # E: reportDynamicAttributeAccess
    attrgetter("name")(run)  # E: reportDynamicAttributeAccess
    sorted([run], key=getter("name"))  # E: reportDynamicAttributeAccess
    object.__getattribute__(run, "name")  # E: reportDynamicAttributeAccess


def writes(run: Run) -> None:
    setattr(run, "name", "x")  # E: reportDynamicAttributeAccess
    put(run, "name", "x")  # E: reportDynamicAttributeAccess
    delattr(run, "name")  # E: reportDynamicAttributeAccess
    object.__setattr__(run, "name", "x")  # E: reportDynamicAttributeAccess
    object.__delattr__(run, "name")  # E: reportDynamicAttributeAccess
    builtins.object.__setattr__(run, "name", "x")  # E: reportDynamicAttributeAccess


# An alias is reported where it is made, so it hides nothing.
read: Callable[..., object] = getattr  # E: reportDynamicAttributeAccess
read(Run("a"), "name")


def takes_reader(reader: Callable[..., object] = getattr) -> None:  # E: reportDynamicAttributeAccess
    reader(Run("a"), "name")


# --- pytest


def test_typed(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(operator, "add", None)  # E: reportDynamicAttributeAccess
    monkeypatch.setattr("operator.add", None)  # E: reportDynamicAttributeAccess
    monkeypatch.delattr(operator, "add")  # E: reportDynamicAttributeAccess
    with monkeypatch.context() as scoped:
        scoped.setattr(operator, "add", None)  # E: reportDynamicAttributeAccess


def test_other_name(mp: MonkeyPatch, maybe: MonkeyPatch | None) -> None:
    mp.setattr(operator, "add", None)  # E: reportDynamicAttributeAccess
    (
        mp
        .setattr(operator, "add", None)  # E: reportDynamicAttributeAccess
    )
    if maybe:
        maybe.setattr(operator, "add", None)  # E: reportDynamicAttributeAccess
    put_later = mp.setattr  # E: reportDynamicAttributeAccess
    put_later(operator, "add", None)
    with MonkeyPatch.context() as scoped:
        scoped.delattr(operator, "add")  # E: reportDynamicAttributeAccess


# pytest passes fixtures by name, so most tests don't annotate them.
def test_unannotated(monkeypatch, mp):
    monkeypatch.setattr(operator, "add", None)  # E: reportDynamicAttributeAccess
    monkeypatch.delattr(operator, "add")  # E: reportDynamicAttributeAccess
    mp.setattr(operator, "add", None)  # E: reportDynamicAttributeAccess
    with monkeypatch.context() as scoped:
        scoped.setattr(operator, "add", None)  # E: reportDynamicAttributeAccess


# --- unittest.mock


@patch("operator.add")  # E: reportDynamicAttributeAccess
@patch.object(operator, "add")  # E: reportDynamicAttributeAccess
@mock.patch.object(operator, "add")  # E: reportDynamicAttributeAccess
def test_decorated(*_: object) -> None:
    with p("operator.add"), p.object(operator, "add"):  # E: reportDynamicAttributeAccess, reportDynamicAttributeAccess
        pass
    with patch_by_name("operator.add"):  # E: reportDynamicAttributeAccess
        pass
    mock.patch("operator.add").start()  # E: reportDynamicAttributeAccess
    mock.patch.multiple(operator, add=None)  # E: reportDynamicAttributeAccess
    unittest.mock.patch("operator.add")  # E: reportDynamicAttributeAccess
    reexport.patch_by_name("operator.add")  # E: reportDynamicAttributeAccess
    replace = patch.object  # E: reportDynamicAttributeAccess
    replace(operator, "add")


def test_mocker(mocker: MockerFixture) -> None:
    mocker.patch("operator.add")  # E: reportDynamicAttributeAccess
    mocker.patch.object(operator, "add")  # E: reportDynamicAttributeAccess
    mocker.patch.multiple(operator, add=None)  # E: reportDynamicAttributeAccess


def test_mocker_unannotated(mocker, session_mocker):
    mocker.patch("operator.add")  # E: reportDynamicAttributeAccess
    mocker.patch.object(operator, "add")  # E: reportDynamicAttributeAccess
    session_mocker.patch("operator.add")  # E: reportDynamicAttributeAccess
