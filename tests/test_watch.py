"""Exercise the shipped CLI and its fallback, with an optional native watcher."""

from __future__ import annotations

import asyncio
import os
from pathlib import Path

import pyrighter
from nodejs_wheel.executable import ROOT_DIR


def test_watch_incremental(tmp_path: Path):
    asyncio.run(_exercise_watch(tmp_path))


async def _exercise_watch(root: Path) -> None:
    # Invoke Node directly so teardown owns the watcher process on every OS.
    node = Path(ROOT_DIR) / ("node.exe" if os.name == "nt" else "bin/node")
    cli = Path(pyrighter.__file__).with_name("index.js")
    (root / "nested").mkdir()
    source = root / "values.py"
    _ = source.write_text("x: int = 1\n", encoding="utf-8")
    _ = (root / "consumer.py").write_text("from values import x\ny: int = x\n", encoding="utf-8")
    process = await asyncio.create_subprocess_exec(
        node,
        cli,
        "--watch",
        "--verbose",
        ".",
        cwd=root,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT,
    )

    async def report() -> bytes:
        assert process.stdout is not None
        return await asyncio.wait_for(process.stdout.readuntil(b"Watching for file changes..."), 20)

    try:
        assert b"0 errors" in await report()
        _ = source.write_text('x: str = "a"\n', encoding="utf-8")
        bad = await report()
        assert b"consumer.py" in bad, bad
        assert b"reportAssignmentType" in bad, bad
        _ = source.write_text("x: int = 1\n", encoding="utf-8")
        assert b"0 errors" in await report()
        added = root / "nested" / "new.py"
        _ = added.write_text("a: str = 1\n", encoding="utf-8")
        assert b"new.py" in await report()
        _ = added.rename(added.with_suffix(".txt"))
        assert b"0 errors" in await report()
    finally:
        if process.returncode is None:
            process.kill()
        _ = await process.wait()
