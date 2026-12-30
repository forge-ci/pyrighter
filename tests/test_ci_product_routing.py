"""Check product builds stay in nightly and explicit release workflows (GEN-047)."""

from __future__ import annotations

from pathlib import Path
from typing import TypedDict, cast

import pytest
import yaml
from build.ci_release_plan import Event, compute_release_plan, main

_WORKFLOWS = Path(__file__).parents[1] / ".github/workflows"


class Workflow(TypedDict):
    on: dict[str, object]


def triggers(name: str) -> set[str]:
    text = (_WORKFLOWS / name).read_text(encoding="utf-8")
    workflow = cast(Workflow, yaml.load(text, Loader=yaml.BaseLoader))
    return set(workflow["on"])


def test_only_a_version_change_on_main_can_auto_release():
    for event in (Event.PULL_REQUEST, Event.MERGE_GROUP, Event.SCHEDULE):
        plan = compute_release_plan(event, "refs/heads/main", "0.5.0", "0.5.1")
        assert not plan.run_release
        assert plan.run_tests is (event is Event.SCHEDULE)
    assert not compute_release_plan(Event.PUSH, "refs/heads/main", "0.5.0", "0.5.0").run_release
    assert not compute_release_plan(Event.PUSH, "refs/heads/topic", "0.5.0", "0.5.1").run_release
    assert compute_release_plan(Event.PUSH, "refs/heads/main", "0.5.0", "0.5.1").run_release
    assert compute_release_plan(Event.DISPATCH, "refs/heads/main", "", "0.5.1").run_release


def test_release_workflow_is_gated_before_builds():
    assert triggers("build_and_release.yml") == {"schedule", "workflow_dispatch", "push"}
    release = (_WORKFLOWS / "build_and_release.yml").read_text(encoding="utf-8")
    assert "packages/pyright-internal/src/pyrighterVersion.json" in release
    assert "fromJSON(needs.release-plan.outputs.plan).run_release" in release
    assert "fromJSON(needs.release-plan.outputs.plan).run_tests" in release
    for action in (
        "os: [macos-latest, windows-latest, ubuntu-latest]",
        "npm test",
        "generate-docstubs-linux",
        "generate-docstubs-windows",
        "uv build",
        "smoke test the wheel",
        "gh release create",
        "uv publish --trusted-publishing always",
    ):
        assert action in release
    assert "github.ref == 'refs/heads/main' && steps.version-exists.outcome == 'failure'" in release


def test_validation_keeps_lint_and_skips_the_editable_product_build():
    assert triggers("validation.yml") == {"pull_request", "merge_group", "push"}
    validation = (_WORKFLOWS / "validation.yml").read_text(encoding="utf-8")
    assert "ci-lint local-gate verify" in validation
    assert "soldr lint" in validation
    assert "needs.verify.outputs.skip_lint" in validation
    for command in validation.splitlines():
        if "uv sync" in command:
            assert "--no-install-project" in command
        if "uv run" in command:
            assert "--no-sync" in command or "--no-project" in command
    assert "npm test" not in validation


def test_primer_never_builds_the_pr_or_merge_base_on_pr_events():
    assert triggers("mypy_primer_pr.yaml") == {"schedule", "workflow_dispatch"}


@pytest.mark.parametrize(("version", "enabled"), [("0.5.0", False), ("0.5.1", True)])
def test_main_version_file_controls_the_release_job(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, version: str, *, enabled: bool
):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("GITHUB_EVENT_NAME", "push")
    monkeypatch.setenv("GITHUB_REF", "refs/heads/main")
    output = tmp_path / "outputs"
    monkeypatch.setenv("GITHUB_OUTPUT", str(output))
    relative = Path("packages/pyright-internal/src/pyrighterVersion.json")
    for root, value in [(tmp_path, version), (tmp_path / "previous", "0.5.0")]:
        path = root / relative
        path.parent.mkdir(parents=True)
        _ = path.write_text(f'"{value}"', encoding="utf-8")
    main()
    assert output.read_text(encoding="utf-8").startswith(
        f'plan={{"run_release": {str(enabled).lower()},'
    )
