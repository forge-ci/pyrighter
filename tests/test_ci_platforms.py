"""pyrighter: macOS and Windows runners stay off PRs and ordinary pushes, and releases wait for them."""

from __future__ import annotations

from pathlib import Path
from typing import NotRequired, TypedDict, cast

from yaml import BaseLoader, load


class Job(TypedDict):
    needs: NotRequired[str | list[str]]
    uses: NotRequired[str]
    strategy: NotRequired[dict[str, dict[str, str]]]


class Workflow(TypedDict):
    on: dict[str, object]
    jobs: dict[str, Job]


def workflow(name: str) -> Workflow:
    text = Path(".github/workflows", name).read_text(encoding="utf-8")
    # `BaseLoader` keeps the `on` key a string
    return cast("Workflow", load(text, Loader=BaseLoader))  # noqa: S506


def test_pull_requests_test_on_linux_only():
    strategy = workflow("validation.yml")["jobs"]["tests"].get("strategy", {})
    os_expression = strategy["matrix"]["os"]
    assert """github.event_name == 'pull_request' && '["ubuntu-latest"]'""" in os_expression


def test_platforms_run_nightly():
    triggers = workflow("validation.yml")["on"]
    assert "schedule" in triggers


def test_required_cannot_be_skipped():
    text = Path(".github/workflows/validation.yml").read_text(encoding="utf-8")
    required = text[text.index("\n  required:") :]
    assert "if: ${{ always() }}" in required
    assert '[ "${result}" = success ] || exit 1' in required


def test_publishing_waits_for_the_platform_tests():
    jobs = workflow("auto-release.yml")["jobs"]
    assert jobs["platform-tests"].get("uses", "").endswith("/.github/workflows/validation.yml")
    assert "platform-tests" in jobs["build-and-release"].get("needs", [])
