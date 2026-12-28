# pyright: reportUnusedParameter=false, reportUnusedVariable=false, reportUnreachable=false
# Slice C true-positive sample: SD007, SD002, TYP006, and leaked wire bags
import json
import json as j
from dataclasses import dataclass
from json import loads as jloads
from typing import TypeAlias

# pyrighter: edge wire aliases
JsonValue: TypeAlias = None | bool | int | float | str | list["JsonValue"] | dict[str, "JsonValue"]
# pyrighter: edge
JsonObject: TypeAlias = dict[str, JsonValue]
# pyrighter: edge
WireAlias: TypeAlias = dict[str, object]


@dataclass(frozen=True)
class Config:
    host: str
    port: int


# --- reportUntypedDeserializer: raw deserializers outside a typed parse edge
TOP_DOC = json.loads("{}")  # E: reportUntypedDeserializer


def read_config(raw: str) -> Config:
    doc: object = json.loads(raw)  # E: reportUntypedDeserializer
    assert isinstance(doc, dict)
    return Config(host="a", port=80)


def read_aliased(raw: str) -> int:
    _ = j.loads(raw)  # E: reportUntypedDeserializer
    _ = jloads(raw)  # E: reportUntypedDeserializer
    return 0


def main() -> int:
    _ = json.loads("{}")  # E: reportUntypedDeserializer
    return 0


# --- reportEdgeBagReturn + reportUntypedDeserializer: edge returning raw bag
def parse_raw_dict(raw: str) -> dict[str, object]:  # E: reportEdgeBagReturn
    return json.loads(raw)  # E: reportUntypedDeserializer


def parse_json_obj(raw: str) -> JsonObject:  # E: reportEdgeBagReturn
    return json.loads(raw)  # E: reportUntypedDeserializer


def parse_list_of_bags(raw: str) -> list[JsonObject]:  # E: reportEdgeBagReturn
    return json.loads(raw)  # E: reportUntypedDeserializer


def parse_aliased_bag(raw: str) -> WireAlias:  # E: reportEdgeBagReturn
    return json.loads(raw)  # E: reportUntypedDeserializer


def parse_bare_object(raw: str) -> object:  # E: reportEdgeBagReturn
    return json.loads(raw)  # E: reportUntypedDeserializer


# pyrighter: edge
def load_untyped(raw: str) -> JsonObject | None:  # E: reportEdgeBagReturn
    return json.loads(raw)  # E: reportUntypedDeserializer


# --- reportEdgeBagReturn: serializers returning raw bags instead of TypedDict
class Host:
    def to_wire(self) -> dict[str, object]:  # E: reportEdgeBagReturn
        return {}

    def to_json(self) -> JsonObject:  # E: reportEdgeBagReturn
        return {}


def build_fleet_report() -> WireAlias:  # E: reportEdgeBagReturn
    return {}


# --- reportDictRecord: JsonObject leaked into non-edge signatures or dataclass fields
def process_internal(doc: JsonObject) -> int:  # E: reportDictRecord
    return len(doc)


@dataclass(frozen=True)
class BadRecord:
    raw: JsonObject  # E: reportDictRecord


# --- reportTypeIgnoreComment: bans all `# type: ignore` including dead ones
x: int = 1  # type: ignore  # E: reportTypeIgnoreComment
y: int = 2  # type: ignore[assignment]  # E: reportTypeIgnoreComment
