# pyright: reportUnusedParameter=false, reportUnusedVariable=false, reportUnreachable=false, reportUnusedFunction=false, reportUnusedExcept=false
# reportKeyboardInterruptHandling: swallowing KeyboardInterrupt strands Ctrl-C.
import _thread


def handle_keyboard_interrupt(ki: KeyboardInterrupt) -> None:
    _thread.interrupt_main()


def notify_main_thread() -> None:
    _thread.interrupt_main()


def _log_only() -> None:
    print("interrupted")


# 1. Direct except KeyboardInterrupt swallowing Ctrl-C
def swallow_kbi() -> bool:
    try:
        return True
    except KeyboardInterrupt:  # E: reportKeyboardInterruptHandling
        print("swallowed")
        return False


# 2. Tuple containing KeyboardInterrupt swallowing Ctrl-C (real bug in soldr/zccache)
def swallow_kbi_tuple() -> bool:
    try:
        return True
    except (Exception, KeyboardInterrupt) as exc:  # E: reportKeyboardInterruptHandling
        print(exc)
        return False


# 3. Python 3.11+ except* KeyboardInterrupt swallowing Ctrl-C
def swallow_kbi_group() -> None:
    try:
        pass
    except* KeyboardInterrupt:  # E: reportKeyboardInterruptHandling
        print("swallowed group")


# 4. Calling a helper that does NOT propagate does not satisfy the rule
def swallow_with_noop_helper() -> None:
    try:
        pass
    except KeyboardInterrupt:  # E: reportKeyboardInterruptHandling
        _log_only()


# 5. Nested def containing `raise` inside except KeyboardInterrupt does NOT propagate
def nested_def_raise_trap() -> None:
    try:
        pass
    except KeyboardInterrupt:  # E: reportKeyboardInterruptHandling
        def inner() -> None:
            raise RuntimeError("not propagating")

        _ = inner


# 6. Swallowing except BaseException without preceding KBI handler / raise / dispatch
def swallow_base_exception() -> None:
    try:
        pass
    except BaseException:  # E: reportKeyboardInterruptHandling
        print("swallowed base")


# 7. Swallowing bare except: without preceding KBI handler / raise
def swallow_bare_except() -> None:
    try:
        pass
    except:  # E: reportKeyboardInterruptHandling
        print("swallowed bare")


# 8. Handler ordering trap: except BaseException BEFORE except KeyboardInterrupt
def ordering_trap() -> None:
    try:
        pass
    except BaseException:  # E: reportKeyboardInterruptHandling
        print("intercepts KBI first!")
    except KeyboardInterrupt:
        raise


# 9. KBI003: misplaced handle_keyboard_interrupt() in try body
def misplaced_in_try_body() -> None:
    try:
        handle_keyboard_interrupt(KeyboardInterrupt())  # E: reportKeyboardInterruptHandling
    except ValueError:
        pass


# 10. KBI003: misplaced notify_main_thread() in non-KBI except handler
def misplaced_in_other_except() -> None:
    try:
        pass
    except ValueError:
        notify_main_thread()  # E: reportKeyboardInterruptHandling


# 11. KBI003 sibling AFTER nested try block (regression test for FastLED return-vs-continue bug)
def misplaced_after_nested_try() -> None:
    try:
        try:
            pass
        except KeyboardInterrupt:
            raise
        notify_main_thread()  # E: reportKeyboardInterruptHandling
    except ValueError:
        pass
