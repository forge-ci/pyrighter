"""Private running-process v2 broker for a fixed Pyrighter invocation."""

from __future__ import annotations

import hashlib
import json
import os
import queue
import re
import secrets
import sys
import time
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from enum import Enum
from importlib.util import find_spec, module_from_spec, spec_from_file_location
from io import BytesIO
from multiprocessing import AuthenticationError
from multiprocessing.connection import Client, Listener
from pathlib import Path
from subprocess import PIPE, Popen  # ruff: ignore[suspicious-subprocess-import] fixed executables, no shell
from threading import Thread
from typing import IO, TYPE_CHECKING, cast

from nodejs_wheel.executable import ROOT_DIR

if TYPE_CHECKING:
    from collections.abc import Callable, Generator
    from multiprocessing.connection import Connection as UnixConnection, PipeConnection
    from types import ModuleType

    from pyrighter._vendor.running_process.broker_v2 import Service

    Connection = UnixConnection | PipeConnection

_PACKAGE = Path(__file__).parent
_NODE = Path(ROOT_DIR) / ("node.exe" if os.name == "nt" else "bin/node")
_IDLE = 300
# A trimmed analyzer stays this long. Pushes are usually further apart than five minutes.
_RETAIN = 3600
# Node and its libraries read these once at startup. Everything else in the environment travels
# with each request, so shells and agents with different environments share an analyzer.
_STARTUP_ENV = {
    "CI",
    "CONTINUOUS_INTEGRATION",
    "BUILD_ID",
    "BUILD_NUMBER",
    "RUN_ID",
    "GITHUB_ACTIONS",
    "GITLAB_CI",
    "TF_BUILD",
    "TEAMCITY_VERSION",
    "JENKINS_URL",
    "CODEBUILD_BUILD_ARN",
    "BUILDKITE",
    "FORCE_COLOR",
    "NO_COLOR",
    "TZ",
}


class _Mode(Enum):
    COLD = "cold"
    INCREMENTAL = "incremental"
    MEMORY = "memory"
    DISK = "disk"
    PARTIAL = "partial"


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


class _Acceptor:
    """Add a timeout to Listener.accept, which has no portable one."""

    def __init__(self, listener: Listener):
        self._listener = listener
        self._result: queue.Queue[Connection | Exception] = queue.Queue()
        self._pending = False

    def _receive(self) -> None:
        try:
            self._result.put(self._listener.accept())
        except (AuthenticationError, OSError, EOFError) as exc:
            self._result.put(exc)

    def accept(self, seconds: int) -> Connection:
        # After a timeout the same thread keeps waiting, so a later call gets its client.
        if not self._pending:
            self._pending = True
            Thread(target=self._receive, daemon=True).start()
        try:
            item = self._result.get(timeout=seconds)
        except queue.Empty as exc:
            raise TimeoutError("broker accept timed out") from exc
        self._pending = False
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
        # Protobuf is slow to import. Both processes load it while Node starts.
        from pyrighter._vendor.running_process.broker_v2 import Service  # ruff: ignore[import-outside-top-level]

        return Service("pyrighter-" + self.path.stem[-32:], "1.0.0")

    def request(self, command: bytes) -> bytes:
        with Client(self.address, authkey=self.key) as control:
            address = self.service.negotiate(_Stream(control))
        with Client(address, authkey=self.key) as data:
            data.send_bytes(command)
            if not data.poll(_IDLE):
                raise TimeoutError("analysis timed out")
            return data.recv_bytes()


def _next_client(broker: _Acceptor, writer: IO[bytes], reader: IO[bytes]) -> Connection | None:
    """Wait for a client. Shrink the analyzer while idle, until it is not worth keeping."""
    for _ in range(_RETAIN // _IDLE):
        with suppress(TimeoutError):
            return broker.accept(_IDLE)
        _ = writer.write(b"trim\n")
        writer.flush()
        if reader.readline() != b"keep\n":
            return None
    return None


def _dispatch(
    service: Service, broker: Listener, backend: Listener, writer: IO[bytes], reader: IO[bytes]
) -> None:
    clients = _Acceptor(broker)
    data = _Acceptor(backend)
    while control := _next_client(clients, writer, reader):
        with control:
            service.serve_hello(_Stream(control), str(backend.address))
        with data.accept(30) as client:
            if not client.poll(30):
                return
            command_bytes = client.recv_bytes()
            if command_bytes == b"stop":
                client.send_bytes(b"")
                return
            if not command_bytes.startswith(b"check ") or b"\n" in command_bytes:
                raise ValueError("invalid analysis command")
            _ = writer.write(command_bytes + b"\n")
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
        analyzer = _digest((_PACKAGE / "dist/pyright.js").read_bytes())
        command = [
            str(_NODE),
            # Bytecode survives garbage collection, so the next process can load it.
            "--no-flush-bytecode",
            str(_PACKAGE / "index.js"),
            "--internal-pyrighter-server",
            str(path.parent),
            analyzer,
            # V8 rejects bytecode from another Node version, so each installation has a file.
            str(path.parent / f"code-{_digest((analyzer + str(_NODE)).encode())[:32]}.bin"),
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
                with suppress(FileNotFoundError):
                    if _Endpoint.load(path).key == bootstrap.key:
                        _discard(path)


@contextmanager
def _restricted_process(allowed: set[str]) -> Generator[None, None, None]:
    """Hide the caller's environment and create private files while launching."""
    environment = dict(os.environ)
    umask = os.umask(0o077) if os.name == "posix" else None
    for name in environment:
        if name.upper() not in allowed:
            del os.environ[name]
    try:
        yield
    finally:
        os.environ.update(environment)
        if umask is not None:
            _ = os.umask(umask)


def _try_lock(file: IO[bytes]) -> bool:
    with suppress(OSError):
        if sys.platform == "win32":
            import msvcrt  # ruff: ignore[import-outside-top-level]

            msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl  # ruff: ignore[import-outside-top-level]

            fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    return False


@contextmanager
def _exclusive(path: Path) -> Generator[None, None, None]:
    """
    Hold an advisory file lock. Importing filelock would take a quarter of a warm check.

    Raises:
        TimeoutError: another process kept the lock.

    """
    deadline = time.monotonic() + _IDLE
    with path.open("a+b") as file:
        while not _try_lock(file):
            if time.monotonic() > deadline:
                raise TimeoutError(f"timed out waiting for {path}")
            time.sleep(0.02)
        # Closing the file releases the lock.
        yield


def _daemon_launcher() -> ModuleType:
    """
    Load `running_process.daemon` by itself.

    It only needs the standard library. Importing the package also loads its terminal and process
    monitoring support, which takes longer than everything else in this process.

    Raises:
        ImportError: running-process is missing or has another layout.

    """
    package = find_spec("running_process")
    if package is None or package.origin is None:
        raise ImportError("running-process is not installed")
    name = "running_process.daemon"
    spec = spec_from_file_location(name, Path(package.origin).with_name("daemon.py"))
    if spec is None or spec.loader is None:
        raise ImportError("running-process has no daemon module")
    module = module_from_spec(spec)
    # Dataclasses look up their module while it runs.
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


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
    # Each trampoline has its own private runtime, including racing launches.
    name = "pyrighter-" + secrets.token_hex(12)
    with _restricted_process(allowed):
        spawn = cast("Callable[..., object]", _daemon_launcher().spawn_daemon)
        _ = spawn(
            [sys.executable, "-I", "-m", "pyrighter._broker", str(path), name],
            name=name,
            cwd=Path.cwd(),
        )
    with _Acceptor(callback).accept(30) as startup:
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


def _discard(path: Path) -> None:
    """Delete an endpoint. Windows refuses while the other side reads it to do the same."""
    for _ in range(100):
        with suppress(PermissionError):
            path.unlink(missing_ok=True)
            return
        time.sleep(0.02)
    path.unlink(missing_ok=True)


def _stop(path: Path) -> None:
    with suppress(FileNotFoundError, ConnectionRefusedError):
        _ = _Endpoint.load(path).request(b"stop")
    _discard(path)


def _start_or_stop(
    root: Path, workspace: str, target: Path | None, args: list[str], command: bytes
) -> bytes:
    # Serialize discovery and startup. Established brokers serialize their own
    # clients, so warm checks need neither a workspace lock nor its imports.
    with _exclusive(root / (workspace + ".lock")):
        paths = list(root.glob(workspace + "-*.sock"))
        if target is None:
            for path in paths:
                _stop(path)
            _ = sys.stdout.write(f"Stopped {len(paths)} Pyrighter daemon(s).\n")
            return b""
        try:
            response = _Endpoint.load(target).request(command)
        except (FileNotFoundError, ConnectionRefusedError):
            if len(paths) >= 4:
                _stop(min(paths, key=lambda p: p.stat().st_mtime_ns))
            response = _start(target, args).request(command)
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
        _ = _start_or_stop(root, workspace, None, args, b"stop")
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
            sorted(
                (name, value)
                for name, value in os.environ.items()
                if name in _STARTUP_ENV or name.startswith("NODE_")
            ),
        ]).encode()
    )
    target = root / f"{workspace}-{identity}.sock"
    command = b"check " + json.dumps(dict(os.environ)).encode()
    try:
        response = _Endpoint.load(target).request(command)
    except (FileNotFoundError, ConnectionRefusedError):
        response = _start_or_stop(root, workspace, target, args, command)
    result = parse_reply(response)
    if os.getenv("PYRIGHTER_DAEMON_TRACE") == "1":
        _emit_trace(result)
    _ = sys.stdout.buffer.write(result.stdout.encode())
    _ = sys.stderr.buffer.write(result.stderr.encode())
    return result.status


if __name__ == "__main__":
    runtime = sys.argv[2]
    if not re.fullmatch(r"pyrighter-[0-9a-f]{24}", runtime):
        raise ValueError("invalid trampoline name")
    try:
        _serve(Path(sys.argv[1]))
    finally:
        from running_process.daemon import cleanup_runtime

        cleanup_runtime(runtime)
