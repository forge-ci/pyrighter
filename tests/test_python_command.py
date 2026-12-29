from __future__ import annotations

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


def test_default_parallel_and_single_thread_override(tmp_path: Path):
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
    if (os.cpu_count() or 1) >= 4:
        assert "Using " in default_run.stdout
        assert " threads" in default_run.stdout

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
