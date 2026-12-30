import argparse as ap
from argparse import ArgumentParser as Parser, Namespace as Raw
from dataclasses import dataclass
from typing import NamedTuple, overload

parser = Parser()


def main() -> None:
    args = parser.parse_args()  # E: reportArgparseNamespace
    print(args.sha)  # E: reportArgparseNamespace
    print(getattr(args, "command"))  # E: reportArgparseNamespace
    print(vars(args))  # E: reportArgparseNamespace
    parser.parse_known_args()  # E: reportArgparseNamespace
    parser.parse_intermixed_args()  # E: reportArgparseNamespace
    parser.parse_known_intermixed_args()  # E: reportArgparseNamespace


def run(raw: Raw) -> None:  # E: reportArgparseNamespace
    print(raw.runner)  # E: reportArgparseNamespace


def parse_leak() -> tuple[Raw, list[str]]:  # E: reportArgparseNamespace
    return parser.parse_known_args()  # E: reportArgparseNamespace


def parse_untyped():
    return parser.parse_args()  # E: reportArgparseNamespace


def parse_weak() -> object:
    return parser.parse_args()  # E: reportArgparseNamespace


@dataclass(frozen=True)
class Args:
    sha: str

    @staticmethod
    def from_namespace(raw: ap.Namespace) -> "Args":
        sha: object = raw.sha
        if not isinstance(sha, str):
            raise ValueError("missing SHA")
        return Args(sha)


def parse_args() -> Args:
    raw, _ = parser.parse_known_args()
    return Args.from_namespace(raw)


def cli() -> Args:  # pyrighter: edge
    return Args.from_namespace(parser.parse_args())


class Other:
    def parse_args(self) -> Args:
        return Args("abc")


print(Other().parse_args().sha, parse_args().sha)


def parse_bad() -> Args:
    raw = parser.parse_args()
    run(raw)  # E: reportArgparseNamespace
    return Args(**vars(raw))  # E: reportArgparseNamespace


def parse_command() -> Args:
    raw = parser.parse_args()
    if not hasattr(raw, "sha"):
        parser.error("missing SHA")
    return Args.from_namespace(raw)


parse = parser.parse_args
parse()  # E: reportArgparseNamespace


class Check(NamedTuple):
    verbose: bool


def parse_subcommand() -> Args | Check:
    raw = parser.parse_args()
    if raw.command == "check":
        return Check(bool(raw.verbose))
    return Args.from_namespace(raw)


def parse_sink(value: object) -> None:
    print(value)


def convert(raw: Raw) -> Args:  # pyrighter: edge
    return Args.from_namespace(raw)


class State:
    saved: object = None

    def parse_options(self) -> Args:
        self.other: object = parser.parse_args()  # E: reportArgparseNamespace
        return Args("ok")

    def parse_args(self, namespace: object) -> None:
        print(namespace)


def parse_forward(state: State) -> Args:
    raw = parser.parse_args()
    parse_sink(raw)  # E: reportArgparseNamespace
    parse_sink([raw])  # E: reportArgparseNamespace
    state.saved = raw  # E: reportArgparseNamespace
    print(raw.__dict__)  # E: reportArgparseNamespace
    print(getattr(raw, "__dict__"))  # E: reportArgparseNamespace
    return convert(raw)


cached: object = None


def parse_storage(state: State) -> Args:
    global cached
    state.saved, _ = parser.parse_known_args()  # E: reportArgparseNamespace
    state.parse_args(namespace=parser.parse_args())  # E: reportArgparseNamespace
    cached = parser.parse_args()  # E: reportArgparseNamespace
    raw, state.saved = parser.parse_known_args()
    return Args.from_namespace(raw)


def parse_defaults() -> Args:
    defaults = Raw(sha="main")
    raw = parser.parse_args(namespace=defaults)
    raw = parser.parse_args([], raw)
    return Args.from_namespace(raw)


def parse_nonlocal() -> Args:
    saved: object = None

    def parse_inner() -> Args:
        nonlocal saved
        saved = parser.parse_args()  # E: reportArgparseNamespace
        return Args("ok")

    return parse_inner()


@overload
def parse_record(value: Raw) -> Args: ...
@overload
def parse_record(value: str) -> Args: ...
def parse_record(value: Raw | str) -> Args:
    return Args(value) if isinstance(value, str) else Args.from_namespace(value)


def parse_overloaded() -> Args:
    return parse_record(parser.parse_args())
