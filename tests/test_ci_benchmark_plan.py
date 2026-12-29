from __future__ import annotations

import json
from typing import TYPE_CHECKING

from build.ci_benchmark_plan import (
    BenchmarkTriggerPlan,
    IssueCommentEvent,
    IssueState,
    compute_benchmark_trigger_plan,
    parse_event_file,
    parse_issue_comment_event,
    write_plan_output,
)

if TYPE_CHECKING:
    from pathlib import Path


def test_trigger_open_pr_benchmark_comment():
    plan = compute_benchmark_trigger_plan(
        IssueCommentEvent(
            is_pull_request=True, issue_state=IssueState.OPEN, comment_body="/benchmark"
        )
    )
    assert plan == BenchmarkTriggerPlan(
        should_trigger=True, reason="open pull request comment starts with /benchmark"
    )


def test_skip_non_pr_issue_comment():
    plan = compute_benchmark_trigger_plan(
        IssueCommentEvent(
            is_pull_request=False, issue_state=IssueState.OPEN, comment_body="/benchmark"
        )
    )
    assert plan.should_trigger is False
    assert "not on a pull request" in plan.reason


def test_skip_closed_pr_comment():
    plan = compute_benchmark_trigger_plan(
        IssueCommentEvent(
            is_pull_request=True, issue_state=IssueState.OTHER, comment_body="/benchmark"
        )
    )
    assert plan.should_trigger is False
    assert "not open" in plan.reason


def test_skip_unrelated_comment_body():
    plan = compute_benchmark_trigger_plan(
        IssueCommentEvent(
            is_pull_request=True, issue_state=IssueState.OPEN, comment_body="looks good to me"
        )
    )
    assert plan.should_trigger is False
    assert "/benchmark" in plan.reason


def test_parse_event_and_write_plan_output(tmp_path: Path):
    parsed = parse_issue_comment_event(
        json.dumps({
            "issue": {
                "pull_request": {"url": "https://api.github.com/repos/o/r/pulls/1"},
                "state": "open",
            },
            "comment": {"body": "/benchmark"},
        })
    )
    assert compute_benchmark_trigger_plan(parsed).should_trigger is True

    event_file = tmp_path / "event.json"
    _ = event_file.write_text(
        json.dumps({
            "issue": {"pull_request": {}, "state": "open"},
            "comment": {"body": "/benchmark"},
        }),
        encoding="utf-8",
    )
    assert compute_benchmark_trigger_plan(parse_event_file(event_file)).should_trigger is False

    output_file = tmp_path / "github_output.txt"
    payload = write_plan_output(BenchmarkTriggerPlan(should_trigger=True, reason="ok"), output_file)
    assert payload == '{"reason":"ok","should_trigger":true}'
    assert output_file.read_text(encoding="utf-8") == f"plan={payload}\n"
