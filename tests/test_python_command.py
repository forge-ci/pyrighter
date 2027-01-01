from __future__ import annotations

import json
import os
from subprocess import run
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from pathlib import Path


def test_version():
    """
    pretty useless test, this is mainly just making sure the python wrapper scripts aren't
    busted
    """
    result = run(["pyrighter", "--version"], check=True, capture_output=True)
    assert result.returncode == 0
    assert result.stdout.startswith(b"pyrighter ")
    assert b"(basedpyright " in result.stdout
    assert b"more right than pyright" in result.stdout
    assert b"based on pyright " in result.stdout


def test_help_documents_default_threads():
    result = run(["pyrighter", "--help"], check=True, capture_output=True)
    assert result.returncode == 0
    assert b"--threads" in result.stdout
    assert b"default: auto, up to 8" in result.stdout


def test_python_version_is_not_a_platform(tmp_path: Path):
    """Two Python versions share a stub, which only has the declarations of one of them."""
    config = {
        "pythonVersion": "3.10",
        "executionEnvironments": [{"root": "new", "pythonVersion": "3.15"}],
    }
    _ = (tmp_path / "pyrightconfig.json").write_text(json.dumps(config), encoding="utf-8")
    (tmp_path / "new").mkdir()
    for name in ("old.py", "new/new.py"):
        _ = (tmp_path / name).write_text("import json\n\njson.loads\n", encoding="utf-8")
    result = run(["pyrighter", "--outputjson", "."], cwd=tmp_path, check=False, capture_output=True)
    assert b'"filesAnalyzed": 2' in result.stdout, result.stderr
    assert b"reportPlatformSpecificMember" not in result.stdout


def test_adaptive_parallel_and_single_thread_override(tmp_path: Path):
    for index in range(5):
        _ = (tmp_path / f"mod_{index}.py").write_text(
            f"from __future__ import annotations\n\nVALUE_{index}: int = {index}\n",
            encoding="utf-8",
        )

    default_run = run(
        ["pyrighter", "--verbose", "."],
        cwd=tmp_path,
        check=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    assert default_run.returncode == 0, default_run.stdout + default_run.stderr
    assert "Using " not in default_run.stdout
    _ = (tmp_path / "large.py").write_text("#" * 65536, encoding="utf-8")
    # A new configuration has no reusable verdicts, so the whole project is checked.
    _ = (tmp_path / "pyrightconfig.json").write_text('{"reportMissingImports": "warning"}')
    parallel = run(["pyrighter", "--verbose", "."], cwd=tmp_path, check=False, capture_output=True)
    assert parallel.returncode == 0, parallel.stdout + parallel.stderr
    if (os.cpu_count() or 1) >= 4:
        assert b"Using " in parallel.stdout
        assert b" threads" in parallel.stdout

    single_run = run(
        ["pyrighter", "--verbose", "--threads", "1", "."],
        cwd=tmp_path,
        check=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    assert single_run.returncode == 0, single_run.stdout + single_run.stderr
    assert "Using " not in single_run.stdout


def test_worker_batches_report_each_file_once(tmp_path: Path):
    for index in range(48):
        _ = (tmp_path / f"mod_{index}.py").write_text(f"VALUE: str = {index}\n", encoding="utf-8")
    result = run(
        ["pyrighter", "--threads", "2", "--outputjson", "."],
        cwd=tmp_path,
        check=False,
        capture_output=True,
    )
    assert result.returncode == 1, result.stderr
    assert result.stdout.count(b'"reportAssignmentType"') == 48
    for index in range(48):
        assert result.stdout.count(f'mod_{index}.py"'.encode()) == 1


def test_worker_invalid_config_fails_before_dispatch(tmp_path: Path):
    for index in range(4):
        _ = (tmp_path / f"mod_{index}.py").write_text("x = 1\n", encoding="utf-8")
    _ = (tmp_path / "pyrightconfig.json").write_text("{bad:", encoding="utf-8")
    for extra in ([], ["--outputjson"]):
        result = run(
            ["pyrighter", "--threads", "2", *extra, "."],
            cwd=tmp_path,
            check=False,
            capture_output=True,
        )
        assert result.returncode == 3, result.stdout + result.stderr


def test_parallel_baseline_errors_and_json(tmp_path: Path):
    for index in range(6):
        _ = (tmp_path / f"file{index}.py").write_text("x: str = 1\n", encoding="utf-8")
    args = ["pyrighter", "--threads", "2", "--outputjson", "--baselinefile", "base.json"]
    initial = run([*args, "--writebaseline", "."], cwd=tmp_path, check=False, capture_output=True)
    assert (tmp_path / "base.json").is_file(), initial.stderr
    assert isinstance(json.loads(initial.stdout), dict)
    _ = (tmp_path / "file0.py").write_text("x: str = 'fixed'\n", encoding="utf-8")
    for mode, code in (("lock", 3), ("discard", 0)):
        result = run(
            [*args, "--baselinemode", mode, "."], cwd=tmp_path, check=False, capture_output=True
        )
        assert result.returncode == code, result.stdout + result.stderr
        assert isinstance(json.loads(result.stdout), dict)


def test_parallel_imported_argparse_edge(tmp_path: Path):
    _ = (tmp_path / "options.py").write_text(
        "import argparse\n"
        "from dataclasses import dataclass\n"
        "from typing import cast\n"
        "@dataclass\n"
        "class Args:\n"
        "    name: str\n"
        "def convert(raw: argparse.Namespace) -> Args:  # pyrighter: edge\n"
        "    name = cast(object, raw.name)\n"
        "    if not isinstance(name, str):\n"
        "        raise ValueError()\n"
        "    return Args(name)\n",
        encoding="utf-8",
    )
    _ = (tmp_path / "cli.py").write_text(
        "import argparse\n"
        "from options import Args, convert\n"
        "def parse_args() -> Args:\n"
        "    return convert(argparse.ArgumentParser().parse_args())\n",
        encoding="utf-8",
    )
    args = ["pyrighter", "--threads", "2", "--outputjson", "."]
    clean = run(args, cwd=tmp_path, check=False, capture_output=True)
    assert clean.returncode == 0, clean.stdout + clean.stderr
    nested = tmp_path / "commands"
    nested.mkdir()
    _ = (nested / "unsafe.py").write_text(
        "import argparse\nraw = argparse.ArgumentParser().parse_args()\n", encoding="utf-8"
    )
    result = run(args, cwd=tmp_path, check=False, capture_output=True)
    assert result.returncode == 1, result.stdout + result.stderr
    assert b"reportArgparseNamespace" in result.stdout
