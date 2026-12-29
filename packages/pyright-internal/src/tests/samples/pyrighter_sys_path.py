# pyright: reportUnusedParameter=false, reportUnusedVariable=false, reportUnreachable=false
# reportSysPathMutation: real-world origin -- agents patching `sys.path.insert(0, ...)` so a script can import
# a sibling module, instead of making it a real package and running it with `uv run` / `uvx`.
import os
import site
import sys
import sys as system
from os import environ
from site import addsitedir

sys.path.insert(0, "/tmp")  # E: reportSysPathMutation
sys.path.append("/tmp")  # E: reportSysPathMutation
sys.path.extend(["/tmp"])  # E: reportSysPathMutation
sys.path.remove("/tmp")  # E: reportSysPathMutation
sys.path.pop()  # E: reportSysPathMutation
sys.path.clear()  # E: reportSysPathMutation
sys.path[0] = "/tmp"  # E: reportSysPathMutation
sys.path += ["/tmp"]  # E: reportSysPathMutation
sys.path = ["/tmp"]  # E: reportSysPathMutation
system.path.insert(0, "/tmp")  # E: reportSysPathMutation
site.addsitedir("/tmp")  # E: reportSysPathMutation
addsitedir("/tmp")  # E: reportSysPathMutation
os.environ["PYTHONPATH"] = "/tmp"  # E: reportSysPathMutation
environ["PYTHONPATH"] = "/tmp"  # E: reportSysPathMutation
os.environ.setdefault("PYTHONPATH", "/tmp")  # E: reportSysPathMutation
os.environ.update({"PYTHONPATH": "/tmp"})  # E: reportSysPathMutation
os.environ.update(PYTHONPATH="/tmp")  # E: reportSysPathMutation
del os.environ["PYTHONPATH"]  # E: reportSysPathMutation

# reading sys.path, reading PYTHONPATH, and editing other lists/env vars is fine
first = sys.path[0]
_ = os.environ.get("PYTHONPATH")
os.environ["OTHER_VAR"] = "1"
paths = list(sys.path)
paths.insert(0, "/tmp")
paths.append(first)
