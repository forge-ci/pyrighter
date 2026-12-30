from pathlib import Path

class DaemonHandle:
    pid: int

def spawn_daemon(
    cmd: list[str] | str,
    *,
    name: str,
    cwd: str | Path | None = None,
    env: dict[str, str] | None = None,
    log_path: str | Path | None = None,
) -> DaemonHandle: ...
def cleanup_runtime(name: str) -> None: ...
