"""Private running-process v2 broker for a fixed Pyrighter invocation."""

from __future__ import annotations

import hashlib
import json
import os
import queue
import re
import secrets
import sys
from contextlib import suppress
from dataclasses import dataclass
from enum import Enum
from io import BytesIO
from multiprocessing import AuthenticationError
from multiprocessing.connection import Client, Listener
from pathlib import Path
from subprocess import PIPE, Popen, run  # ruff: ignore[suspicious-subprocess-import] fixed executables, no shell
from threading import Thread
from typing import IO, TYPE_CHECKING, cast

from nodejs_wheel.executable import ROOT_DIR

from pyrighter._vendor.running_process.broker_v2 import Service

if TYPE_CHECKING:
    from multiprocessing.connection import Connection as UnixConnection, PipeConnection

    Connection = UnixConnection | PipeConnection

_PACKAGE = Path(__file__).parent
_NODE = Path(ROOT_DIR) / ("node.exe" if os.name == "nt" else "bin/node")
_IDLE = 300


class _Mode(Enum):
    COLD = "cold"
    INCREMENTAL = "incremental"
    MEMORY = "memory"
    DISK = "disk"


@dataclass(frozen=True)
class _Invocation:
    args: list[str]
    env: dict[str, str]


def parse_invocation(data: bytes) -> _Invocation:
    args, env = cast(tuple[object, object], json.loads(data))
    if not isinstance(args, list) or not all(
        isinstance(arg, str) for arg in cast(list[object], args)
    ):
        raise ValueError("invalid argument list")
    if not isinstance(env, dict) or not all(
        isinstance(k, str) and isinstance(v, str)
        for k, v in cast(dict[object, object], env).items()
    ):
        raise ValueError("invalid environment")
    return _Invocation(cast(list[str], args), cast(dict[str, str], env))


@dataclass(frozen=True)
class _Reply:
    status: int
    stdout: str
    stderr: str
    pid: int
    mode: _Mode


def parse_reply(data: bytes) -> _Reply:
    raw = cast(dict[str, object], json.loads(data))
    status, stdout, stderr, pid, mode = (
        raw.get(k) for k in ("status", "stdout", "stderr", "pid", "mode")
    )
    if not isinstance(status, int) or not isinstance(pid, int) or not isinstance(mode, str):
        raise TypeError("invalid analyzer status")
    if not isinstance(stdout, str) or not isinstance(stderr, str):
        raise TypeError("invalid analyzer output")
    return _Reply(status, stdout, stderr, pid, _Mode(mode))


def _digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _private_directory() -> Path:
    root = Path(os.getenv("XDG_CACHE_HOME") or Path.home() / ".cache") / "pyrighter"
    if not root.is_absolute():
        raise ValueError("XDG_CACHE_HOME must be absolute")
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    stat = root.lstat()
    if (
        root.is_symlink()
        or not root.is_dir()
        or (os.name == "posix" and (stat.st_uid != os.getuid() or stat.st_mode & 0o077))
    ):
        raise RuntimeError(
            f"Unsafe daemon directory (expected private ownership and mode 0700): {root}"
        )
    return root


class _Stream:
    """Carry one bounded broker frame per authenticated IPC message."""

    def __init__(self, connection: Connection):
        self.connection = connection
        self.buffer = BytesIO()

    def write(self, data: bytes) -> int:
        self.connection.send_bytes(data)
        return len(data)

    def flush(self) -> None:
        pass

    def read(self, size: int) -> bytes:
        if not self.buffer.tell():
            if not self.connection.poll(30):
                raise TimeoutError("broker handshake timed out")
            self.buffer = BytesIO(self.connection.recv_bytes(65541))
        return self.buffer.read(size)


def _accept(listener: Listener, seconds: int) -> Connection:
    # Listener.accept has no portable timeout (including Windows named pipes).
    result: queue.Queue[Connection | Exception] = queue.Queue()

    def receive() -> None:
        try:
            result.put(listener.accept())
        except (AuthenticationError, OSError, EOFError) as exc:
            result.put(exc)

    Thread(target=receive, daemon=True).start()
    try:
        item = result.get(timeout=seconds)
    except queue.Empty as exc:
        raise TimeoutError("broker accept timed out") from exc
    if isinstance(item, Exception):
        raise item
    return item


@dataclass(frozen=True)
class _Endpoint:
    path: Path
    key: bytes
    address: str

    @classmethod
    def load(cls, path: Path) -> _Endpoint:
        token, address = path.read_text(encoding="utf-8").split("\n", 1)
        return cls(path, bytes.fromhex(token), address)

    def save(self) -> None:
        tmp = self.path.with_suffix(".tmp")
        _ = tmp.write_text(self.key.hex() + "\n" + self.address, encoding="utf-8")
        _ = tmp.replace(self.path)

    @property
    def service(self) -> Service:
        return Service("pyrighter-" + self.path.stem[-32:], "1.0.0")

    def request(self, command: bytes) -> bytes:
        with Client(self.address, authkey=self.key) as control:
            address = self.service.negotiate(_Stream(control))
        with Client(address, authkey=self.key) as data:
            data.send_bytes(command)
            if not data.poll(_IDLE):
                raise TimeoutError("analysis timed out")
            return data.recv_bytes()


def _dispatch(
    service: Service, broker: Listener, backend: Listener, writer: IO[bytes], reader: IO[bytes]
) -> None:
    while True:
        try:
            control = _accept(broker, _IDLE)
        except TimeoutError:
            return
        with control:
            service.serve_hello(_Stream(control), str(backend.address))
        with _accept(backend, 30) as client:
            if not client.poll(30):
                return
            command_bytes = client.recv_bytes(5)
            if command_bytes == b"stop":
                client.send_bytes(b"")
                return
            if command_bytes != b"check":
                raise ValueError("invalid analysis command")
            _ = writer.write(b"check\n")
            writer.flush()
            reply = reader.readline()
            if not reply:
                raise RuntimeError("analysis worker exited")
            client.send_bytes(reply)


def _serve(path: Path) -> None:
    bootstrap = _Endpoint.load(path.with_suffix(".startup"))
    with Client(bootstrap.address, authkey=bootstrap.key) as startup:
        # The launcher's sidecar never receives the caller's secrets or CLI arguments.
        invocation = parse_invocation(startup.recv_bytes())
        command = [
            str(_NODE),
            str(_PACKAGE / "index.js"),
            "--internal-pyrighter-server",
            str(path.parent),
            path.stem.split("-")[-1],
            *invocation.args,
        ]
        with (
            Listener(authkey=bootstrap.key, backlog=64) as broker,
            Listener(authkey=bootstrap.key) as backend,
            Popen(command, stdin=PIPE, stdout=PIPE, env=invocation.env, text=False) as process,  # ruff: ignore[subprocess-without-shell-equals-true] fixed Node executable
        ):
            if process.stdin is None or process.stdout is None:
                raise RuntimeError("missing analyzer pipes")
            startup.send_bytes(str(broker.address).encode())
            try:
                _dispatch(bootstrap.service, broker, backend, process.stdin, process.stdout)
            finally:
                process.stdin.close()
                if path.exists() and _Endpoint.load(path).key == bootstrap.key:
                    path.unlink()


def _bootstrap(path: Path, args: list[str], callback: Listener, key: bytes) -> _Endpoint:
    # running-process records the launch environment in a sidecar. Only
    # pass paths needed to locate the runtime and the Python interpreter.
    allowed = {
        "PATH",
        "HOME",
        "USERPROFILE",
        "LOCALAPPDATA",
        "SYSTEMROOT",
        "TEMP",
        "TMP",
        "TMPDIR",
        "XDG_DATA_HOME",
        "LD_LIBRARY_PATH",
        "DYLD_LIBRARY_PATH",
    }
    launched = run(  # ruff: ignore[subprocess-without-shell-equals-true] fixed interpreter
        [sys.executable, "-I", "-m", "pyrighter._launch", str(path)],
        env={k: v for k, v in os.environ.items() if k.upper() in allowed},
        check=False,
    )
    if launched.returncode:
        raise RuntimeError("running-process failed to launch the broker")
    with _accept(callback, 30) as startup:
        startup.send_bytes(json.dumps([args, dict(os.environ)]).encode())
        if not startup.poll(30):
            raise TimeoutError("analysis worker startup timed out")
        endpoint = _Endpoint(path, key, startup.recv_bytes().decode())
        endpoint.save()
        return endpoint


def _start(path: Path, args: list[str]) -> _Endpoint:
    key = secrets.token_bytes(32)
    with Listener(authkey=key) as callback:
        _Endpoint(path.with_suffix(".startup"), key, str(callback.address)).save()
        try:
            return _bootstrap(path, args, callback, key)
        finally:
            path.with_suffix(".startup").unlink(missing_ok=True)


def _stop(path: Path) -> None:
    with suppress(FileNotFoundError, ConnectionRefusedError):
        _ = _Endpoint.load(path).request(b"stop")
    path.unlink(missing_ok=True)


def _start_or_stop(root: Path, workspace: str, target: Path | None, args: list[str]) -> bytes:
    # Serialize discovery and startup. Established brokers serialize their own
    # clients, so warm checks need neither a workspace lock nor its imports.
    from filelock import FileLock  # ruff: ignore[import-outside-top-level] cold path only

    with FileLock(str(root / (workspace + ".lock")), timeout=_IDLE):
        paths = list(root.glob(workspace + "-*.sock"))
        if target is None:
            for path in paths:
                _stop(path)
            _ = sys.stdout.write(f"Stopped {len(paths)} Pyrighter daemon(s).\n")
            return b""
        try:
            response = _Endpoint.load(target).request(b"check")
        except (FileNotFoundError, ConnectionRefusedError):
            if len(paths) >= 4:
                _stop(min(paths, key=lambda p: p.stat().st_mtime_ns))
            response = _start(target, args).request(b"check")
        return response


def _emit_trace(result: _Reply) -> None:  # pyrighter: edge
    _ = sys.stderr.write(f"pyrighter daemon {result.pid} {result.mode.value}\n")


def check(args: list[str]) -> int:
    root = _private_directory()
    workspace = _digest(os.fsencode(Path.cwd()))[:12]
    if "-" in args:
        i = args.index("-")
        args[i : i + 1] = [str(Path(file).absolute()) for file in sys.stdin.read().split()]
    if args == ["--daemon-stop"]:
        _ = _start_or_stop(root, workspace, None, args)
        return 0
    identity = _digest(
        json.dumps([
            str(Path.cwd()),
            sys.executable,
            sys.version,
            str(_NODE),
            str(_PACKAGE),
            _digest((_PACKAGE / "dist/pyright.js").read_bytes()),
            _digest(Path(__file__).read_bytes()),
            args,
            sorted(os.environ.items()),
        ]).encode()
    )
    target = root / f"{workspace}-{identity}.sock"
    try:
        response = _Endpoint.load(target).request(b"check")
    except (FileNotFoundError, ConnectionRefusedError):
        response = _start_or_stop(root, workspace, target, args)
    result = parse_reply(response)
    if os.getenv("PYRIGHTER_DAEMON_TRACE") == "1":
        _emit_trace(result)
    _ = sys.stdout.buffer.write(result.stdout.encode())
    _ = sys.stderr.buffer.write(result.stderr.encode())
    return result.status


if __name__ == "__main__":
    from running_process.daemon import cleanup_runtime

    runtime = sys.argv[2]
    if not re.fullmatch(r"pyrighter-[0-9a-f]{24}", runtime):
        raise ValueError("invalid trampoline name")
    try:
        _serve(Path(sys.argv[1]))
    finally:
        cleanup_runtime(runtime)
