# pyright: reportUnusedParameter=false, reportUnusedVariable=false, reportUnusedFunction=false, reportUnreachable=false
# Slice C false-positive guard sample: MUST emit 0 diagnostics (even with reportAny=error!).
import json
from dataclasses import dataclass
from enum import Enum
from typing import TypeAlias, TypedDict

# pyrighter: edge
JsonValue: TypeAlias = None | bool | int | float | str | list["JsonValue"] | dict[str, "JsonValue"]
# pyrighter: edge
JsonObject: TypeAlias = dict[str, JsonValue]


class Status(Enum):
    OK = 1
    ERR = 2


@dataclass(frozen=True)
class Config:
    host: str
    port: int


class HostWire(TypedDict):
    host: str
    port: int


# 1. Typed `parse_*` calling `json.loads` and returning frozen dataclass (0 reportAny too!)
def parse_config(raw: str) -> Config:
    doc: object = json.loads(raw)
    if not isinstance(doc, dict):
        raise ValueError("expected object")
    host = doc.get("host")
    port = doc.get("port")
    if not isinstance(host, str) or not isinstance(port, int) or isinstance(port, bool):
        raise ValueError("invalid config")
    return Config(host=host, port=port)


# 2. Private `_parse_*` calling `json.loads` and returning frozen dataclass
def _parse_private(raw: str) -> Config:
    doc: object = json.loads(raw)
    if not isinstance(doc, dict):
        raise ValueError("expected table")
    return Config(host=str(doc.get("host", "")), port=8080)


# 3. Backwards-compatible `# stringly: edge` above decorator
class Loader:
    # stringly: edge
    @classmethod
    def from_json(cls, raw: str) -> Config:
        doc: object = json.loads(raw)
        if not isinstance(doc, dict):
            raise ValueError("expected mapping")
        return Config(host=str(doc.get("host", "")), port=80)


# 4. Backwards-compatible `# typing: edge <reason>` on multi-line signature
def load_status(  # typing: edge API JSON status payload
    raw: str,
) -> Status:
    doc: object = json.loads(raw)
    if isinstance(doc, dict) and doc.get("status") == "ok":
        return Status.OK
    return Status.ERR


# 5. Edge narrowing helper accepting `JsonObject` and returning concrete scalar
# pyrighter: edge narrow string field from wire object
def _json_str(obj: JsonObject, key: str) -> str:
    val = obj.get(key)
    return val if isinstance(val, str) else ""


# 6. Wire serializer returning concrete TypedDict + `json.dumps` on TypedDict
class Host:
    def __init__(self, cfg: Config) -> None:
        self._cfg = cfg

    def to_wire(self) -> HostWire:
        return {"host": self._cfg.host, "port": self._cfg.port}

    def to_json(self) -> str:
        return json.dumps(self.to_wire())


# 7. Non-deserializer `.loads()` method (TypeEvaluator resolves fullName != json.loads)
class CustomCache:
    def loads(self, key: str) -> int:
        return len(key)


def read_cache(c: CustomCache) -> int:
    return c.loads("abc")
