# pyright: reportUnusedParameter=false, reportUnusedVariable=false, reportUnreachable=false, reportUnusedFunction=false
# Valid subprocess encoding & non-system calls -- zero diagnostics expected.
import subprocess
from subprocess import Popen, check_output, run


class RunningProcess:
    def __init__(
        self,
        cmd: list[str],
        *,
        capture: bool = False,
        capture_output: bool = False,
        text: bool = True,
        encoding: str | None = None,
    ) -> None:
        pass

    @staticmethod
    def run(
        cmd: list[str],
        *,
        capture_output: bool = False,
        text: bool = True,
        encoding: str | None = None,
    ) -> None:
        pass


def ok_subprocess_calls() -> None:
    subprocess.run(["echo", "hi"], text=True, encoding="utf-8")
    subprocess.run(["echo", "hi"], text=True, encoding="utf-8", errors="replace")
    subprocess.run(["echo", "hi"])  # bytes mode
    run(["echo", "hi"], capture_output=True)  # bytes mode
    Popen(["echo", "hi"], stdout=subprocess.PIPE, text=True, encoding="utf-8")
    check_output(["echo", "hi"], text=True, encoding="utf-8")
    RunningProcess(["echo", "hi"], capture=True, encoding="utf-8")
    RunningProcess(["echo", "hi"], capture=True, text=False)  # explicit bytes
    RunningProcess(["echo", "hi"])  # not capturing
    RunningProcess.run(["echo", "hi"], capture_output=True, encoding="utf-8")
