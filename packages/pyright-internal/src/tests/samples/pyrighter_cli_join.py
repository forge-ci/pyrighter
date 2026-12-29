# pyright: reportUnusedParameter=false, reportUnusedVariable=false, reportUnreachable=false, reportUnusedFunction=false
# reportSpaceJoinCliArgs: joining CLI arg sequences with " ".join() corrupts arguments with spaces.
import shlex
import sys
from collections.abc import Sequence


def bad_joins(
    args: list[str],
    cmd: Sequence[str],
    compiler_flags: tuple[str, ...],
    extra_args: list[str],
) -> None:
    _ = " ".join(args)  # E: reportSpaceJoinCliArgs
    _ = ' '.join(cmd)  # E: reportSpaceJoinCliArgs
    _ = " ".join(compiler_flags)  # E: reportSpaceJoinCliArgs
    _ = " ".join(extra_args)  # E: reportSpaceJoinCliArgs
    _ = " ".join(sys.argv[1:])  # E: reportSpaceJoinCliArgs


def ok_joins(
    words: list[str],
    lines: list[str],
    cmd: list[str],
    args: list[str],
) -> None:
    _ = shlex.join(cmd)
    _ = shlex.join(args)
    _ = " ".join(words)
    _ = "\n".join(lines)
    _ = ",".join(args)
