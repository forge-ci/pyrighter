# pyright: reportUnusedParameter=false, reportUnusedVariable=false, reportUnreachable=false, reportUnusedFunction=false
# Valid KeyboardInterrupt handling patterns -- zero diagnostics expected.
import _thread
from _thread import interrupt_main


def handle_keyboard_interrupt(ki: KeyboardInterrupt) -> None:
    _thread.interrupt_main()


def handle_keyboard_interrupt_properly(ki: KeyboardInterrupt) -> None:
    _thread.interrupt_main()


def notify_main_thread() -> None:
    _thread.interrupt_main()


def _abort_workers(ki: KeyboardInterrupt) -> None:
    # First-party helper whose body propagates via _thread.interrupt_main()
    _thread.interrupt_main()
    raise ki


def _rethrow_only(ki: KeyboardInterrupt) -> None:
    raise ki


def ok_bare_raise() -> None:
    try:
        pass
    except KeyboardInterrupt:
        raise


def ok_thread_interrupt_main() -> None:
    try:
        pass
    except KeyboardInterrupt:
        _thread.interrupt_main()


def ok_imported_interrupt_main() -> None:
    try:
        pass
    except KeyboardInterrupt:
        interrupt_main()


def ok_handle_keyboard_interrupt() -> None:
    try:
        pass
    except KeyboardInterrupt as ki:
        handle_keyboard_interrupt(ki)
    except Exception:
        pass


def ok_handle_keyboard_interrupt_properly() -> None:
    try:
        pass
    except KeyboardInterrupt as ki:
        handle_keyboard_interrupt_properly(ki)


def ok_notify_main_thread() -> None:
    try:
        pass
    except KeyboardInterrupt:
        notify_main_thread()


def ok_first_party_helper_body() -> None:
    try:
        pass
    except KeyboardInterrupt as ki:
        _abort_workers(ki)


def ok_first_party_rethrow_helper() -> None:
    try:
        pass
    except KeyboardInterrupt as ki:
        _rethrow_only(ki)


def ok_base_exception_reraises() -> None:
    try:
        pass
    except BaseException:
        print("cleanup")
        raise


def ok_bare_except_reraises() -> None:
    try:
        pass
    except:
        print("cleanup")
        raise


def ok_base_exception_after_kbi() -> None:
    try:
        pass
    except KeyboardInterrupt:
        raise
    except BaseException:
        print("other base exception")


def ok_base_exception_isinstance_dispatch() -> None:
    try:
        pass
    except BaseException as exc:
        if isinstance(exc, KeyboardInterrupt):
            _thread.interrupt_main()
            raise
        print("non-kbi base exception")


def ok_base_exception_isinstance_helper() -> None:
    try:
        pass
    except BaseException as exc:
        if isinstance(exc, KeyboardInterrupt):
            handle_keyboard_interrupt(exc)


def ok_except_exception_normal() -> None:
    # In Python, Exception does not catch KeyboardInterrupt
    try:
        pass
    except Exception:
        pass


def ok_except_group_reraises() -> None:
    try:
        pass
    except* KeyboardInterrupt:
        raise
