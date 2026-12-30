from __future__ import annotations

import sys
from multiprocessing import AuthenticationError

from pyrighter.run_node import run


def main():
    args = sys.argv[1:]
    if any(
        arg in {"-h", "--help", "--version", "--printdiagnosticrulesets", "-w", "--watch"}
        or arg.split("=", 1)[0] == "--createstub"
        for arg in args
    ):
        run("index")
        return
    from pyrighter._broker import check  # ruff: ignore[import-outside-top-level] keep metadata lightweight

    try:
        sys.exit(check(args))
    except (AuthenticationError, OSError, RuntimeError, TypeError, ValueError, EOFError) as exc:
        _ = sys.stderr.write(f"Pyrighter daemon failed: {exc}\n")
        sys.exit(2)
