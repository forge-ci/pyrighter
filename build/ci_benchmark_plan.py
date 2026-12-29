# pyright: strict
"""
Stage-1 typed workflow planner for `.github/workflows/typecheck_benchmark_trigger.yml`.

Reads the GitHub `issue_comment` event payload from `GITHUB_EVENT_PATH` and emits a
single-line frozen-dataclass JSON `plan` output for `GEN-043` / `GEN-043g`.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from enum import Enum
from pathlib import Path
from typing import TypedDict, cast

BENCHMARK_COMMAND_PREFIX = "/benchmark"


class IssueState(Enum):
    """Normalized pull-request state for benchmark authorization."""

    OPEN = "open"
    OTHER = "other"


class BenchmarkTriggerPlanWire(TypedDict):
    """JSON wire representation of `BenchmarkTriggerPlan`."""

    should_trigger: bool
    reason: str


@dataclass(frozen=True)
class IssueCommentEvent:
    """Typed subset of a GitHub `issue_comment` event payload."""

    is_pull_request: bool
    issue_state: IssueState
    comment_body: str


@dataclass(frozen=True)
class BenchmarkTriggerPlan:
    """Typed Stage-1 decision plan for `typecheck_benchmark_trigger.yml`."""

    should_trigger: bool
    reason: str

    def to_wire(self) -> BenchmarkTriggerPlanWire:
        return {"should_trigger": self.should_trigger, "reason": self.reason}


class _RawIssue(TypedDict, total=False):
    pull_request: dict[str, str | None] | None
    state: str


class _RawComment(TypedDict, total=False):
    body: str


class _RawIssueCommentEvent(TypedDict, total=False):
    issue: _RawIssue
    comment: _RawComment


def parse_issue_comment_event(raw_json: str) -> IssueCommentEvent:
    loaded = cast("_RawIssueCommentEvent | list[str] | str | int | None", json.loads(raw_json))
    if not isinstance(loaded, dict):
        return IssueCommentEvent(
            is_pull_request=False, issue_state=IssueState.OTHER, comment_body=""
        )
    issue_raw = loaded.get("issue")
    empty_issue: _RawIssue = {}
    issue: _RawIssue = issue_raw if isinstance(issue_raw, dict) else empty_issue
    comment_raw = loaded.get("comment")
    empty_comment: _RawComment = {}
    comment: _RawComment = comment_raw if isinstance(comment_raw, dict) else empty_comment

    pr_value = issue.get("pull_request")
    state_raw = issue.get("state")
    body_raw = comment.get("body")
    return IssueCommentEvent(
        is_pull_request=bool(pr_value),
        issue_state=IssueState.OPEN if state_raw == IssueState.OPEN.value else IssueState.OTHER,
        comment_body=body_raw if isinstance(body_raw, str) else "",
    )


def parse_event_file(event_path: Path) -> IssueCommentEvent:
    if not event_path.is_file():
        return IssueCommentEvent(
            is_pull_request=False, issue_state=IssueState.OTHER, comment_body=""
        )
    return parse_issue_comment_event(event_path.read_text(encoding="utf-8"))


def compute_benchmark_trigger_plan(event: IssueCommentEvent) -> BenchmarkTriggerPlan:
    if not event.is_pull_request:
        return BenchmarkTriggerPlan(should_trigger=False, reason="comment is not on a pull request")

    if event.issue_state is not IssueState.OPEN:
        return BenchmarkTriggerPlan(should_trigger=False, reason="pull request is not open")

    if not event.comment_body.startswith(BENCHMARK_COMMAND_PREFIX):
        return BenchmarkTriggerPlan(
            should_trigger=False, reason="comment does not start with /benchmark"
        )

    return BenchmarkTriggerPlan(
        should_trigger=True, reason="open pull request comment starts with /benchmark"
    )


def write_plan_output(plan: BenchmarkTriggerPlan, github_output: Path | None) -> str:
    payload = json.dumps(plan.to_wire(), separators=(",", ":"), sort_keys=True)
    if github_output is not None:
        with github_output.open("a", encoding="utf-8") as handle:
            _ = handle.write(f"plan={payload}\n")
    return payload


def main() -> int:
    event_path_raw = os.environ.get("GITHUB_EVENT_PATH", "")
    event = (
        parse_event_file(Path(event_path_raw))
        if event_path_raw
        else IssueCommentEvent(is_pull_request=False, issue_state=IssueState.OTHER, comment_body="")
    )
    plan = compute_benchmark_trigger_plan(event)
    github_output_raw = os.environ.get("GITHUB_OUTPUT", "")
    github_output = Path(github_output_raw) if github_output_raw else None
    payload = write_plan_output(plan, github_output)
    print(f"benchmark-trigger plan: {payload}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
