"""Cross-process coverage for the local analysis server and diagnostic store."""

from __future__ import annotations

import json
import os
import signal
import sys
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from subprocess import CompletedProcess, run
from typing import TYPE_CHECKING, cast

import pytest

if TYPE_CHECKING:
    from collections.abc import Iterator


@dataclass(frozen=True)
class Workspace:
    root: Path
    cache: Path

    def cli(self, *args: str) -> CompletedProcess[bytes]:
        return run(
            ["pyrighter", *args], cwd=self.root, capture_output=True, check=False, timeout=60
        )

    def check(self, mode: str, code: int) -> bytes:
        result = self.cli("--outputjson", ".")
        assert result.returncode == code, result.stdout + result.stderr
        assert result.stderr.split()[-1] == mode.encode(), result.stderr
        return result.stdout

    def stop(self) -> None:
        result = self.cli("--daemon-stop")
        assert result.returncode == 0, result.stderr


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Workspace]:
    directory = tmp_path.parent / (tmp_path.name + "-cache")
    directory.mkdir()
    monkeypatch.setenv("XDG_CACHE_HOME", str(directory))
    monkeypatch.setenv("PYRIGHTER_DAEMON_TRACE", "1")
    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    workspace = Workspace(tmp_path, directory / "pyrighter")
    _ = (tmp_path / "values.py").write_text("value: int = 1\n", encoding="utf-8")
    _ = (tmp_path / "consumer.py").write_text(
        "from values import value\nresult: int = value\n", encoding="utf-8"
    )
    try:
        yield workspace
    finally:
        workspace.stop()


def test_live_edit_restart_and_cache_damage(project: Workspace):
    _ = project.check("cold", 0)
    _ = project.check("memory", 0)
    source = project.root / "values.py"
    _ = source.write_text('value: str = "secret-source"\n', encoding="utf-8")
    bad = project.check("incremental", 1)
    assert b"consumer.py" in bad
    assert b"reportAssignmentType" in bad
    fresh = project.cli("--threads", "1", "--outputjson", ".")
    assert fresh.returncode == 1
    assert json.loads(fresh.stdout)["generalDiagnostics"] == json.loads(bad)["generalDiagnostics"]
    project.stop()
    restored = project.check("disk", 1)
    assert json.loads(restored)["generalDiagnostics"] == json.loads(bad)["generalDiagnostics"]
    project.stop()
    _ = source.write_text("value: int = 1\n", encoding="utf-8")
    _ = project.check("disk", 0)
    project.stop()
    entries = list(project.cache.glob("*.ledger"))
    # The second one belongs to `--threads 1`, or both runs share the only one.
    assert entries
    for entry in entries:
        assert b"secret-source" not in entry.read_bytes()
        _ = entry.write_text("{}", encoding="utf-8")
    _ = project.check("cold", 0)


def test_membership_config_and_stub_changes(project: Workspace):
    nested = project.root / "nested"
    nested.mkdir()
    _ = project.check("cold", 0)
    added = nested / "new.py"
    _ = added.write_text("bad: str = 1\n", encoding="utf-8")
    assert b"new.py" in project.check("partial", 1)
    _ = added.rename(nested / "old.txt")
    _ = project.check("disk", 0)
    stub = project.root / "values.pyi"
    _ = stub.write_text("value: str\n", encoding="utf-8")
    assert b"consumer.py" in project.check("partial", 1)
    _ = stub.write_text("value: int\n", encoding="utf-8")
    _ = project.check("partial", 0)
    config = project.root / "pyrightconfig.json"
    _ = config.write_text("{bad:", encoding="utf-8")
    assert project.cli("--outputjson", ".").returncode == 3
    _ = config.write_text('{"reportAssignmentType": "none"}', encoding="utf-8")
    _ = added.write_text("bad: str = 1\n", encoding="utf-8")
    _ = project.check("cold", 0)


def test_concurrent_clients_and_stop(project: Workspace):
    with ThreadPoolExecutor(max_workers=3) as pool:
        futures = [pool.submit(project.cli, ".") for _ in range(3)]
        results = [future.result() for future in futures]
    assert all(result.returncode == 0 for result in results)
    assert all(b"0 errors" in result.stdout for result in results)
    assert len({result.stderr.split()[2] for result in results}) == 1
    project.stop()
    assert not list(project.cache.glob("*.sock"))


def test_external_dependencies_and_missing_import(project: Workspace):
    lib = project.cache.parent / "external"
    lib.mkdir()
    _ = (project.root / "pyrightconfig.json").write_text(
        json.dumps({"extraPaths": [str(lib)]}), encoding="utf-8"
    )
    _ = (project.root / "consumer.py").write_text(
        "from provider import value\nresult: int = value\n", encoding="utf-8"
    )
    assert b"reportMissingImports" in project.check("cold", 1)
    dependency = lib / "provider.py"
    _ = dependency.write_text("value = 123\n", encoding="utf-8")
    _ = project.check("partial", 0)
    before = dependency.stat()
    _ = dependency.write_text('value = "a"\n', encoding="utf-8")
    os.utime(dependency, ns=(before.st_atime_ns, before.st_mtime_ns))
    assert b"reportAssignmentType" in project.check("partial", 1)


def test_baseline_updates(project: Workspace):
    _ = (project.root / "values.py").write_text('value = "a"\n', encoding="utf-8")
    _ = project.check("cold", 1)
    write = project.cli("--writebaseline", ".")
    assert write.returncode == 1, write.stderr
    assert b"pyrighter daemon" in write.stderr
    _ = project.check("partial", 0)
    _ = project.check("memory", 0)
    baseline = project.root / ".pyrighter" / "baseline.json"
    _ = baseline.write_text("invalid", encoding="utf-8")
    assert project.cli("--outputjson", ".").returncode == 3


def test_parallel_edit_and_restart(project: Workspace, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    args = ("--threads", "2", "--outputjson", ".")
    initial = project.cli(*args)
    assert initial.returncode == 0, initial.stdout + initial.stderr
    assert b" cold" in initial.stderr
    assert b" memory" in project.cli(*args).stderr
    source = project.root / "values.py"
    _ = source.write_text('value: str = "a"\n', encoding="utf-8")
    edited = project.cli(*args)
    assert edited.returncode == 1, edited.stdout + edited.stderr
    assert b" incremental" in edited.stderr
    assert edited.stdout.count(b"reportAssignmentType") == 1
    project.stop()
    restored = project.cli(*args)
    assert b" disk" in restored.stderr
    assert (
        json.loads(restored.stdout)["generalDiagnostics"]
        == json.loads(edited.stdout)["generalDiagnostics"]
    )


@pytest.mark.skipif(os.name != "posix", reason="Unix ownership and permissions")
def test_failure_cannot_bypass_daemon(project: Workspace):
    project.cache.mkdir(mode=0o700)
    project.cache.chmod(0o755)
    try:
        for args in ((), ("--threads", "1"), ("--stats",), ("--writebaseline",)):
            result = project.cli(*args, ".")
            assert result.returncode == 2
            assert b"Unsafe daemon directory" in result.stderr
            assert not result.stdout
    finally:
        project.cache.chmod(0o700)
    assert project.cli("--no-daemon", ".").returncode != 0


def test_worker_deltas_keep_unrelated_errors(project: Workspace):
    _ = (project.root / "unrelated.py").write_text("broken: str = 42\n", encoding="utf-8")
    args = ("--threads", "2", "--outputjson", ".")
    first = project.cli(*args)
    assert first.stdout.count(b"reportAssignmentType") == 1
    path = project.root / "values.py"
    _ = path.write_text('value: str = "bad"\n', encoding="utf-8")
    assert project.cli(*args).stdout.count(b"reportAssignmentType") == 2
    _ = path.write_text("value: int = 1\n", encoding="utf-8")
    last = project.cli(*args)
    # The ledger still has the verdicts from before the edit.
    assert b" disk" in last.stderr
    assert (
        json.loads(first.stdout)["generalDiagnostics"]
        == json.loads(last.stdout)["generalDiagnostics"]
    )


def test_reuse_matches_fresh_analysis(project: Workspace, monkeypatch: pytest.MonkeyPatch):
    """Compare edits that move diagnostics between files with checks that have an empty cache."""
    root = project.root
    (root / "pkg").mkdir()
    steps: list[dict[str, str | None]] = [
        {
            "pkg/__init__.py": "",
            "pkg/base.py": "A = 1\n",
            "user.py": "from pkg.base import A\nb: str = A\n",
        },
        {"pkg/base.py": 'A = "a"\n'},
        {"late.py": "from later import value\nc: str = value\n"},
        {"later.py": "value = 1\n"},
        {"later.pyi": "value: str\n"},
        {"later.pyi": None},
        {"pkg/star.py": "S = 1\n", "all.py": "from pkg.star import *\nd: str = S\n"},
        {"pkg/star.py": "from pkg.base import *\n"},
        {"pkg/base.py": 'S = ""\nA = 1\n'},
        {
            "pkg/__init__.py": "from .base import A as star\n",
            "sub.py": "from pkg import star\nstar.S\n",
        },
        {"pkg/star.py": None},
        {"pkg/base.py": 'A = "a"\n'},
    ]

    def diagnostics(*args: str) -> tuple[int, list[str]]:
        result = project.cli(*args, "--outputjson", ".")
        return result.returncode, sorted(
            json.dumps(item, sort_keys=True)
            for item in cast("list[object]", json.loads(result.stdout)["generalDiagnostics"])
        )

    for number, step in enumerate(steps):
        for name, text in step.items():
            if text is None:
                (root / name).unlink()
            else:
                _ = (root / name).write_text(text, encoding="utf-8")
        if number % 3 == 2:
            project.stop()
        reused = [diagnostics(), diagnostics("--threads", "2")]
        with monkeypatch.context() as patch:
            empty = project.cache.parent / f"fresh-{number}"
            empty.mkdir()
            patch.setenv("XDG_CACHE_HOME", str(empty))
            fresh = diagnostics()
            project.stop()
        assert reused == [fresh, fresh], step


def test_early_workers_match_fresh_analysis(project: Workspace, monkeypatch: pytest.MonkeyPatch):
    """A new process checks edited files before it has planned. Wrong guesses change nothing."""
    root = project.root
    library = root / "library"
    library.mkdir()
    # These project files are found through a search path, like an editable install.
    monkeypatch.setenv("PYTHONPATH", str(library))
    untyped = "def parse(text, strict=False):\n    return [text] if strict else text\n"
    steps: list[dict[str, str | None]] = [
        {
            "library/first.py": untyped,
            "library/second.py": untyped,
            "user.py": "from first import parse\na: int = parse(1)\n",
            "other.py": "from values import value\nb: str = value\n",
        },
        # The previous process did not know this import.
        {"user.py": "from second import parse\na: int = parse('x', True)\n"},
        # Library errors are not reported, so the worker must know that this is a project file.
        {
            "library/third.py": "broken: str = 1\n",
            "user.py": "from third import broken\nbroken.x\n",
        },
        {"library/second.py": untyped.replace("[text]", "{text: 1}")},
        # Two edits, one of them with importers.
        {"values.py": 'value: str = "a"\n', "user.py": "from values import value\nvalue.x\n"},
        # The hinted file or its import is gone.
        {"user.py": None, "consumer.py": "from values import value\nc: int = value\n"},
        {"values.py": None, "consumer.py": "import second\nsecond.missing\n"},
        {"library/second.py": None, "pyrightconfig.json": '{"exclude": ["library"]}'},
        {"consumer.py": "import first\nfirst.missing\nd: int = first.parse('x', True)\n"},
    ]

    def check() -> tuple[int, object]:
        result = project.cli("--outputjson", ".")
        project.stop()
        report = cast("dict[str, object]", json.loads(result.stdout))
        diagnostics = cast("list[object]", report["generalDiagnostics"])
        found = sorted(json.dumps(item, sort_keys=True) for item in diagnostics)
        summary = cast("dict[str, object]", report["summary"])
        return result.returncode, (summary["filesAnalyzed"], found)

    for number, step in enumerate(steps):
        for name, text in step.items():
            if text is None:
                (root / name).unlink()
            else:
                _ = (root / name).write_text(text, encoding="utf-8")
        early = check()
        with monkeypatch.context() as patch:
            empty = project.cache.parent / f"fresh-{number}"
            empty.mkdir()
            patch.setenv("XDG_CACHE_HOME", str(empty))
            fresh = check()
        assert early == fresh, step


@pytest.mark.parametrize("damage", ["", "{}", '{"files": [["x.py", 0, 0, 1, [7]]], "folders": []}'])
def test_damaged_start_hints_only_cost_time(project: Workspace, damage: str):
    _ = project.check("cold", 0)
    project.stop()
    for hints in project.cache.glob("start-*.hints"):
        _ = hints.write_text(damage, encoding="utf-8")
    _ = (project.root / "values.py").write_text('value: str = "a"\n', encoding="utf-8")
    result = project.cli("--outputjson", ".")
    assert result.returncode == 1, result.stderr
    assert result.stdout.count(b"reportAssignmentType") == 1


def test_environments_share_an_analyzer(project: Workspace, monkeypatch: pytest.MonkeyPatch):
    first = project.cli(".").stderr.split()
    monkeypatch.setenv("UNRELATED", "1")
    second = project.cli(".").stderr.split()
    assert first[2] == second[2]
    assert second[3] == b"memory"
    monkeypatch.setenv("CI", "" if os.environ.get("CI") else "true")
    assert project.cli(".").stderr.split()[2] != first[2]


def test_stdin_uses_daemon(project: Workspace):
    for mode in (b"cold", b"memory"):
        result = run(
            ["pyrighter", "--outputjson", "-"],
            input=b"consumer.py\n",
            cwd=project.root,
            capture_output=True,
            timeout=60,
            check=False,
        )
        assert result.returncode == 0, result.stderr
        assert mode in result.stderr
        assert json.loads(result.stdout)["summary"]["filesAnalyzed"] == 1


@pytest.mark.skipif(
    not sys.platform.startswith("linux"), reason="Linux process ownership from procfs"
)
def test_dead_worker_fails_loudly(project: Workspace):
    args = ("--threads", "2", "--outputjson", ".")
    first = project.cli(*args)
    assert first.returncode == 0, first.stderr
    assert b" memory" in project.cli(*args).stderr
    pid = int(first.stderr.split()[2])
    children = Path(f"/proc/{pid}/task/{pid}/children").read_text(encoding="ascii").split()
    assert len(children) == 2
    worker = int(children[0])
    assert b"\x00worker\x00" in Path(f"/proc/{worker}/cmdline").read_bytes()
    os.kill(worker, signal.SIGTERM)
    _ = (project.root / "values.py").write_text('value: str = "bad"\n', encoding="utf-8")
    failed = project.cli(*args)
    assert failed.returncode == 2, failed.stdout + failed.stderr
    assert b"worker" in failed.stderr
    recovered = project.cli(*args)
    assert recovered.returncode == 1
    assert b"reportAssignmentType" in recovered.stdout
