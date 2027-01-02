# reportDynamicAttributeAccess: nothing here reaches an attribute through a string.
import operator
from typing import Any
from unittest import mock
from unittest.mock import AsyncMock, MagicMock, Mock, patch

from pytest import MonkeyPatch


class Dynamic:
    """A class may define how its own attributes are looked up."""

    def __getattr__(self, name: str) -> int:
        raise AttributeError(name)

    def __setattr__(self, name: str, value: int) -> None:
        super().__setattr__(name, value)

    def __delattr__(self, name: str) -> None:
        super().__delattr__(name)


class Store:
    """Methods that only share a name with the functions."""

    def getattr(self, name: str) -> str:
        return name

    def setattr(self, name: str, value: int) -> None:
        print(name, value)

    def patch(self, url: str) -> str:
        return url

    def __setattr__(self, name: str, value: object) -> None:
        super().__setattr__(name, value)


class Client:
    def patch(self, url: str) -> str:
        return url


def test_typed(monkeypatch: MonkeyPatch, store: Store, client: Client, dynamic: Dynamic, anything: Any) -> None:
    monkeypatch.setenv("A", "1")
    monkeypatch.delenv("A")
    monkeypatch.setitem({}, "a", 1)
    store.getattr("name")
    store.setattr("name", 1)
    store.patch("url")
    client.patch("url")
    anything.patch("url")
    dynamic.anything = dynamic.other
    operator.itemgetter("name")({"name": 1})
    print("getattr(x, 'name')")  # getattr


@patch.dict("os.environ", {"A": "1"})
def test_mocks(client) -> None:
    client.patch("url")
    with mock.patch.dict({}, a=1):
        pass
    fake = Mock(spec=Client, side_effect=[1])
    fake.patch.return_value = MagicMock(AsyncMock())


def test_mocker(mocker) -> None:
    mocker.patch.dict({}, {"a": 1})
    mocker.stopall()


def shadowed(getattr: int, patch: str) -> None:
    print(getattr, patch)
