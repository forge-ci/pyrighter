"""Decide whether a main push is an actual Pyrighter release."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from enum import Enum
from pathlib import Path
from typing import TypedDict, cast

_VERSION_FILE = Path("packages/pyright-internal/src/pyrighterVersion.json")


class Event(Enum):
    PUSH = "push"
    PULL_REQUEST = "pull_request"
    MERGE_GROUP = "merge_group"
    DISPATCH = "workflow_dispatch"
    SCHEDULE = "schedule"


class ReleasePlanWire(TypedDict):
    run_release: bool
    run_tests: bool


@dataclass(frozen=True)
class ReleasePlan:
    run_release: bool
    run_tests: bool

    def to_wire(self) -> ReleasePlanWire:
        return ReleasePlanWire(run_release=self.run_release, run_tests=self.run_tests)


def compute_release_plan(event: Event, ref: str, previous: str, current: str) -> ReleasePlan:
    version_change = event is Event.PUSH and ref == "refs/heads/main" and current != previous
    return ReleasePlan(
        run_release=event is Event.DISPATCH or version_change,
        run_tests=event in {Event.SCHEDULE, Event.DISPATCH} or version_change,
    )


def parse_version(root: Path) -> str:
    value = cast(object, json.loads((root / _VERSION_FILE).read_text(encoding="utf-8")))
    if not isinstance(value, str) or not value.strip():
        msg = "Expected a nonempty Pyrighter version"
        raise ValueError(msg)
    return value.strip()


def main() -> None:
    event = Event(os.environ["GITHUB_EVENT_NAME"])
    previous = parse_version(Path("previous")) if event is Event.PUSH else ""
    plan = compute_release_plan(
        event, os.environ["GITHUB_REF"], previous, parse_version(Path.cwd())
    )
    with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as output:
        _ = output.write(f"plan={json.dumps(plan.to_wire())}\n")


if __name__ == "__main__":
    main()
