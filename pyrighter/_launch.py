"""Cold-start helper with a restricted environment for the trampoline sidecar."""

from __future__ import annotations

import os
import secrets
import sys
from pathlib import Path

from running_process.daemon import spawn_daemon


def _launch(path: Path) -> None:
    # Each trampoline has its own private runtime, including racing launches.
    if os.name == "posix":
        _ = os.umask(0o077)
    name = "pyrighter-" + secrets.token_hex(12)
    _ = spawn_daemon(
        [sys.executable, "-I", "-m", "pyrighter._broker", str(path), name],
        name=name,
        cwd=Path.cwd(),
    )


if __name__ == "__main__":
    _launch(Path(sys.argv[1]))
