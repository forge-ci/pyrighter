# pyright: reportUnusedParameter=false, reportUnusedVariable=false, reportUnreachable=false, reportUnusedFunction=false, reportDeprecated=false
# reportSubprocessEncoding & reportOsSystemCall
import os
import subprocess
from os import popen, system
from subprocess import Popen, check_output, run


class RunningProcess:
    def __init__(
        self,
        cmd: list[str],
        *,
        capture: bool = False,
        capture_output: bool = False,
        stdout: int | None = None,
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


def bad_subprocess_encoding() -> None:
    subprocess.run(["echo", "hi"], text=True)  # E: reportSubprocessEncoding
    subprocess.run(["echo", "hi"], universal_newlines=True)  # E: reportSubprocessEncoding
    subprocess.run(["echo", "hi"], errors="replace")  # E: reportSubprocessEncoding
    run(["echo", "hi"], capture_output=True, text=True)  # E: reportSubprocessEncoding
    Popen(["echo", "hi"], stdout=subprocess.PIPE, text=True)  # E: reportSubprocessEncoding
    check_output(["echo", "hi"], text=True)  # E: reportSubprocessEncoding
    subprocess.check_call(["echo", "hi"], text=True)  # E: reportSubprocessEncoding
    subprocess.call(["echo", "hi"], text=True)  # E: reportSubprocessEncoding
    RunningProcess(["echo", "hi"], capture=True)  # E: reportSubprocessEncoding
    RunningProcess.run(["echo", "hi"], capture_output=True)  # E: reportSubprocessEncoding


def bad_os_system_popen() -> None:
    os.system("echo hi")  # E: reportOsSystemCall
    os.popen("echo hi")  # E: reportOsSystemCall
    system("echo hi")  # E: reportOsSystemCall
    popen("echo hi")  # E: reportOsSystemCall
