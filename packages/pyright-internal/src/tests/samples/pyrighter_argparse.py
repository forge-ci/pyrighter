import argparse as ap
from argparse import ArgumentParser as Parser, Namespace as Raw
from dataclasses import dataclass
from typing import NamedTuple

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


def parse_forward(state: State) -> Args:
    raw = parser.parse_args()
    parse_sink(raw)  # E: reportArgparseNamespace
    parse_sink([raw])  # E: reportArgparseNamespace
    state.saved = raw  # E: reportArgparseNamespace
    print(raw.__dict__)  # E: reportArgparseNamespace
    print(getattr(raw, "__dict__"))  # E: reportArgparseNamespace
    return convert(raw)
